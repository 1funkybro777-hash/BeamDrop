package com.beamdrop.app;

import android.content.ContentResolver;
import android.content.Context;
import android.content.res.AssetManager;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.OpenableColumns;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.NetworkInterface;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.Date;
import java.util.Enumeration;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TimeZone;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.zip.CRC32;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;

public class BeamHttpServer {

    private static final int STREAM_BUF = 256 * 1024; // 256 KB per read/write loop
    private static final int DEFAULT_CHUNK_SIZE = 8 * 1024 * 1024; // 8 MB recommended chunk
    private static final String VERSION = "1.0.0";

    private final Context context;
    private final AssetManager assets;
    private final File storageDir;
    private final File metaDir;
    private final File partialDir;
    private final File indexFile;
    private final File notesFile;

    private final List<FileRecord> files = new CopyOnWriteArrayList<>();
    private final List<NoteRecord> notes = new CopyOnWriteArrayList<>();
    private final Map<String, UploadSession> sessions = new ConcurrentHashMap<>();
    private final Map<String, SseClient> sseClients = new ConcurrentHashMap<>();
    private final Map<String, Long> progressThrottle = new ConcurrentHashMap<>();
    private final Set<String> validTokens = Collections.newSetFromMap(new ConcurrentHashMap<>());
    private final SecureRandom random = new SecureRandom();

    private volatile String pinCode = "";
    private volatile boolean running = false;
    private volatile int port = 8080;
    private ServerSocket serverSocket;
    private ExecutorService executor;
    private Thread acceptThread;
    private Thread heartbeatThread;

    public interface StatusListener {
        void onStatusChanged(boolean running, String primaryUrl, int connectedDevices);
    }

    private StatusListener statusListener;

    public BeamHttpServer(Context context) {
        this.context = context.getApplicationContext();
        this.assets = this.context.getAssets();
        this.storageDir = resolveStorageDir(this.context);
        this.metaDir = new File(storageDir, ".beamdrop");
        this.partialDir = new File(metaDir, "partials");
        this.indexFile = new File(metaDir, "index.json");
        this.notesFile = new File(metaDir, "notes.json");
        ensureDirs();
        loadState();
    }

    public void setStatusListener(StatusListener listener) {
        this.statusListener = listener;
    }

    private static File resolveStorageDir(Context ctx) {
        File downloads = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
        if (downloads != null) {
            File candidate = new File(downloads, "BeamDrop");
            if ((candidate.exists() || candidate.mkdirs()) && candidate.canWrite()) {
                return candidate;
            }
        }
        File ext = ctx.getExternalFilesDir("BeamDrop");
        if (ext != null && (ext.exists() || ext.mkdirs())) {
            return ext;
        }
        File internal = new File(ctx.getFilesDir(), "BeamDrop");
        internal.mkdirs();
        return internal;
    }

    private void ensureDirs() {
        storageDir.mkdirs();
        metaDir.mkdirs();
        partialDir.mkdirs();
    }

    public File getStorageDir() {
        return storageDir;
    }

    public int getPort() {
        return port;
    }

    public boolean isRunning() {
        return running;
    }

    public synchronized void start() throws IOException {
        if (running) return;
        executor = Executors.newCachedThreadPool();

        ServerSocket bound = null;
        int chosen = 8080;
        for (int p = 8080; p <= 8095; p++) {
            try {
                ServerSocket ss = new ServerSocket();
                ss.setReuseAddress(true);
                ss.bind(new InetSocketAddress("0.0.0.0", p), 64);
                bound = ss;
                chosen = p;
                break;
            } catch (IOException ignored) {
            }
        }
        if (bound == null) {
            throw new IOException("No available port between 8080 and 8095");
        }
        serverSocket = bound;
        port = chosen;
        running = true;

        acceptThread = new Thread(() -> {
            while (running) {
                try {
                    Socket sock = serverSocket.accept();
                    sock.setTcpNoDelay(true);
                    sock.setSoTimeout(0); // Unlimited transfer duration
                    executor.execute(() -> handleConnection(sock));
                } catch (IOException e) {
                    if (!running) break;
                }
            }
        }, "BeamDrop-Accept");
        acceptThread.start();

        heartbeatThread = new Thread(() -> {
            while (running) {
                try {
                    Thread.sleep(20000);
                    sendHeartbeat();
                } catch (InterruptedException e) {
                    break;
                }
            }
        }, "BeamDrop-Heartbeat");
        heartbeatThread.setDaemon(true);
        heartbeatThread.start();

        notifyStatus();
    }

    public synchronized void stop() {
        running = false;
        if (serverSocket != null) {
            try {
                serverSocket.close();
            } catch (IOException ignored) {
            }
            serverSocket = null;
        }
        for (SseClient c : sseClients.values()) {
            c.close();
        }
        sseClients.clear();
        if (heartbeatThread != null) {
            heartbeatThread.interrupt();
            heartbeatThread = null;
        }
        if (executor != null) {
            executor.shutdownNow();
            executor = null;
        }
        notifyStatus();
    }

    private void notifyStatus() {
        if (statusListener != null) {
            List<NetAddr> addrs = listLocalAddresses(port);
            String primary = addrs.isEmpty() ? ("http://127.0.0.1:" + port) : addrs.get(0).url;
            statusListener.onStatusChanged(running, primary, getDeviceCount());
        }
    }

    public String getPrimaryUrl() {
        List<NetAddr> addrs = listLocalAddresses(port);
        return addrs.isEmpty() ? ("http://127.0.0.1:" + port) : addrs.get(0).url;
    }

    // --- Import from Android Share Sheet (ACTION_SEND / ACTION_SEND_MULTIPLE) ---
    public FileRecord importSharedUri(Uri uri) throws IOException {
        ContentResolver cr = context.getContentResolver();
        String name = "shared_file";
        long size = -1;
        String mime = cr.getType(uri);

        Cursor cursor = null;
        try {
            cursor = cr.query(uri, new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE}, null, null, null);
            if (cursor != null && cursor.moveToFirst()) {
                int nIdx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (nIdx >= 0 && !cursor.isNull(nIdx)) {
                    name = cursor.getString(nIdx);
                }
                int sIdx = cursor.getColumnIndex(OpenableColumns.SIZE);
                if (sIdx >= 0 && !cursor.isNull(sIdx)) {
                    size = cursor.getLong(sIdx);
                }
            }
        } finally {
            if (cursor != null) cursor.close();
        }

        if (mime == null) mime = guessMime(name);
        String cleanRel = sanitizeRelativePath(name);
        File target = uniqueTargetFile(cleanRel);
        File parent = target.getParentFile();
        if (parent != null) parent.mkdirs();

        String relPath = relativeToStorage(target);
        InputStream in = cr.openInputStream(uri);
        if (in == null) throw new IOException("Cannot open shared item");
        long written = 0;
        try (InputStream src = in; OutputStream out = new BufferedOutputStream(new FileOutputStream(target), STREAM_BUF)) {
            byte[] buf = new byte[STREAM_BUF];
            int n;
            while ((n = src.read(buf)) != -1) {
                out.write(buf, 0, n);
                written += n;
            }
        }

        FileRecord rec = new FileRecord(
                UUID.randomUUID().toString(),
                target.getName(),
                relPath,
                written,
                guessMime(target.getName(), mime),
                Build.MODEL != null ? Build.MODEL : "Android Phone",
                "phone",
                isoNow()
        );
        files.add(0, rec);
        saveIndex();
        broadcast("file:added", rec.toJson());
        return rec;
    }

    // --- HTTP Request Handling ---
    private void handleConnection(Socket socket) {
        boolean keepSseOpen = false;
        try {
            InputStream rawIn = new BufferedInputStream(socket.getInputStream(), 65536);
            OutputStream rawOut = new BufferedOutputStream(socket.getOutputStream(), 65536);

            String requestLine = readLineAscii(rawIn);
            if (requestLine == null || requestLine.isEmpty()) {
                return;
            }
            String[] parts = requestLine.split(" ");
            if (parts.length < 2) {
                sendJson(rawOut, 400, "Bad Request", errObj("Malformed request line"));
                return;
            }
            String method = parts[0].toUpperCase(Locale.US);
            String target = parts[1];

            Map<String, String> headers = new HashMap<>();
            String line;
            int headerCount = 0;
            while ((line = readLineAscii(rawIn)) != null && !line.isEmpty()) {
                if (++headerCount > 128) break;
                int colon = line.indexOf(':');
                if (colon > 0) {
                    String k = line.substring(0, colon).trim().toLowerCase(Locale.US);
                    String v = line.substring(colon + 1).trim();
                    headers.put(k, v);
                }
            }

            // Parse path & query
            String rawPath = target;
            String queryStr = "";
            int qIdx = target.indexOf('?');
            if (qIdx >= 0) {
                rawPath = target.substring(0, qIdx);
                queryStr = target.substring(qIdx + 1);
            }
            String pathname;
            try {
                pathname = URLDecoder.decode(rawPath, "UTF-8");
            } catch (Exception e) {
                sendJson(rawOut, 400, "Bad Request", errObj("Invalid URL encoding"));
                return;
            }
            Map<String, String> query = parseQuery(queryStr);
            String remoteIp = "";
            if (socket.getInetAddress() != null) {
                remoteIp = socket.getInetAddress().getHostAddress();
            }
            boolean isHost = isLoopback(remoteIp);

            // Handle Expect: 100-continue for large raw binary uploads
            String expect = headers.get("expect");
            if (expect != null && expect.equalsIgnoreCase("100-continue")) {
                rawOut.write("HTTP/1.1 100 Continue\r\n\r\n".getBytes(StandardCharsets.US_ASCII));
                rawOut.flush();
            }

            if ("GET".equals(method) && "/api/info".equals(pathname)) {
                JSONObject info = new JSONObject();
                info.put("name", "BeamDrop");
                info.put("version", VERSION);
                info.put("port", port);
                info.put("addresses", addressesToJson(listLocalAddresses(port)));
                info.put("storageDir", storageDir.getAbsolutePath());
                info.put("pinRequired", !pinCode.isEmpty());
                info.put("authorized", isAuthorized(isHost, headers, query));
                info.put("isHost", isHost);
                info.put("deviceCount", getDeviceCount());
                info.put("maxFileSize", JSONObject.NULL);
                info.put("chunkSize", DEFAULT_CHUNK_SIZE);
                sendJson(rawOut, 200, "OK", info);
                return;
            }

            if ("POST".equals(method) && "/api/auth/verify".equals(pathname)) {
                JSONObject body = readJsonBody(rawIn, headers);
                if (pinCode.isEmpty()) {
                    JSONObject ok = new JSONObject().put("ok", true).put("authorized", true);
                    sendJson(rawOut, 200, "OK", ok);
                    return;
                }
                String supplied = body.optString("pin", "");
                if (constantTimeEquals(supplied, pinCode)) {
                    String token = newToken();
                    validTokens.add(token);
                    JSONObject ok = new JSONObject()
                            .put("ok", true)
                            .put("authorized", true)
                            .put("token", token);
                    Map<String, String> extra = new HashMap<>();
                    extra.put("Set-Cookie", "beamdrop_token=" + URLEncoder.encode(token, "UTF-8") + "; Path=/; HttpOnly; SameSite=Lax");
                    sendJson(rawOut, 200, "OK", ok, extra);
                } else {
                    sendJson(rawOut, 403, "Forbidden", new JSONObject().put("ok", false).put("error", "Incorrect PIN"));
                }
                return;
            }

            if (pathname.startsWith("/api/")) {
                if (!isAuthorized(isHost, headers, query)) {
                    JSONObject err = new JSONObject().put("error", "PIN required").put("pinRequired", true);
                    sendJson(rawOut, 401, "Unauthorized", err);
                    return;
                }

                // SSE stream
                if ("GET".equals(method) && "/api/events".equals(pathname)) {
                    keepSseOpen = true;
                    handleSse(socket, rawOut, headers, query, remoteIp, isHost);
                    return;
                }

                if ("POST".equals(method) && "/api/device".equals(pathname)) {
                    JSONObject body = readJsonBody(rawIn, headers);
                    String deviceId = truncate(body.optString("deviceId", ""), 80);
                    String name = truncate(body.optString("name", "").trim(), 32);
                    if (deviceId.isEmpty() || name.isEmpty()) {
                        sendJson(rawOut, 400, "Bad Request", errObj("deviceId and name required"));
                        return;
                    }
                    for (SseClient c : sseClients.values()) {
                        if (deviceId.equals(c.deviceId)) {
                            c.deviceName = name;
                        }
                    }
                    JSONArray list = serializeDevices();
                    broadcast("devices", list);
                    sendJson(rawOut, 200, "OK", new JSONObject().put("ok", true).put("devices", list));
                    return;
                }

                if ("POST".equals(method) && "/api/settings".equals(pathname)) {
                    if (!isHost && !pinCode.isEmpty()) {
                        sendJson(rawOut, 403, "Forbidden", errObj("Only the host phone can change PIN settings"));
                        return;
                    }
                    JSONObject body = readJsonBody(rawIn, headers);
                    if (body.has("pin")) {
                        String cleaned = body.optString("pin", "").trim();
                        if (!cleaned.isEmpty() && (cleaned.length() < 4 || cleaned.length() > 12)) {
                            sendJson(rawOut, 400, "Bad Request", errObj("PIN must be 4 to 12 characters (or empty to disable)"));
                            return;
                        }
                        pinCode = cleaned;
                        validTokens.clear();
                        broadcast("settings", new JSONObject().put("pinRequired", !pinCode.isEmpty()));
                    }
                    sendJson(rawOut, 200, "OK", new JSONObject().put("ok", true).put("pinRequired", !pinCode.isEmpty()));
                    return;
                }

                if ("POST".equals(method) && "/api/open-folder".equals(pathname)) {
                    sendJson(rawOut, 200, "OK", new JSONObject().put("ok", true).put("storageDir", storageDir.getAbsolutePath()));
                    return;
                }

                if ("GET".equals(method) && "/api/files".equals(pathname)) {
                    reconcileFiles();
                    sendJson(rawOut, 200, "OK", new JSONObject().put("files", filesToJson()));
                    return;
                }

                if ("POST".equals(method) && "/api/files/clear".equals(pathname)) {
                    int count = files.size();
                    for (FileRecord r : new ArrayList<>(files)) {
                        deleteFileRecord(r.id);
                    }
                    broadcast("files:cleared", new JSONObject().put("count", count));
                    sendJson(rawOut, 200, "OK", new JSONObject().put("ok", true).put("count", count));
                    return;
                }

                if (pathname.startsWith("/api/files/")) {
                    String rest = pathname.substring("/api/files/".length());
                    int slash = rest.indexOf('/');
                    String fileId = slash >= 0 ? rest.substring(0, slash) : rest;
                    String action = slash >= 0 ? rest.substring(slash + 1) : "";

                    if ("DELETE".equals(method) && action.isEmpty()) {
                        FileRecord removed = deleteFileRecord(fileId);
                        if (removed == null) {
                            sendJson(rawOut, 404, "Not Found", errObj("File not found"));
                        } else {
                            broadcast("file:deleted", new JSONObject().put("id", fileId));
                            sendJson(rawOut, 200, "OK", new JSONObject().put("ok", true).put("id", fileId));
                        }
                        return;
                    }

                    if (("GET".equals(method) || "HEAD".equals(method)) &&
                            ("stream".equals(action) || "download".equals(action))) {
                        FileRecord rec = findFile(fileId);
                        if (rec == null) {
                            sendJson(rawOut, 404, "Not Found", errObj("File not found"));
                            return;
                        }
                        File f = safeResolve(storageDir, rec.relativePath);
                        if (f == null || !f.isFile()) {
                            sendJson(rawOut, 404, "Not Found", errObj("File not found"));
                            return;
                        }
                        serveFileWithRange(method, rawOut, headers, f, rec.name, rec.mimeType,
                                "download".equals(action) ? "attachment" : "inline");
                        return;
                    }
                }

                if (("GET".equals(method) || "POST".equals(method)) && "/api/download-zip".equals(pathname)) {
                    Set<String> idFilter = new HashSet<>();
                    if ("GET".equals(method)) {
                        String ids = query.get("ids");
                        if (ids != null && !ids.trim().isEmpty()) {
                            for (String s : ids.split(",")) {
                                if (!s.trim().isEmpty()) idFilter.add(s.trim());
                            }
                        }
                    } else {
                        JSONObject body = readJsonBody(rawIn, headers);
                        JSONArray arr = body.optJSONArray("ids");
                        if (arr != null) {
                            for (int i = 0; i < arr.length(); i++) {
                                idFilter.add(arr.optString(i));
                            }
                        }
                    }
                    streamZipResponse(rawOut, idFilter);
                    return;
                }

                if ("POST".equals(method) && "/api/upload/init".equals(pathname)) {
                    JSONObject body = readJsonBody(rawIn, headers);
                    String filename = body.optString("filename", "unnamed_file");
                    long size = body.optLong("size", 0);
                    String mimeType = body.optString("mimeType", "");
                    String sender = sanitizeSegment(body.optString("sender", "Device"));
                    if (sender.isEmpty()) sender = "Device";
                    String senderType = body.optString("senderType", detectDeviceType(headers.get("user-agent")));
                    String clientKey = truncate(body.optString("clientKey", ""), 128);
                    String cleanRel = sanitizeRelativePath(filename);

                    UploadSession existing = null;
                    if (!clientKey.isEmpty()) {
                        for (UploadSession s : sessions.values()) {
                            if (clientKey.equals(s.clientKey) && cleanRel.equals(s.relativePath) &&
                                    s.totalSize == size && s.partFile.exists()) {
                                existing = s;
                                break;
                            }
                        }
                    }
                    if (existing != null) {
                        long received = existing.partFile.length();
                        JSONObject res = new JSONObject()
                                .put("uploadId", existing.id)
                                .put("offset", received)
                                .put("totalSize", existing.totalSize)
                                .put("resumed", received > 0);
                        sendJson(rawOut, 200, "OK", res);
                        return;
                    }

                    String id = UUID.randomUUID().toString();
                    File part = new File(partialDir, id + ".part");
                    try (FileOutputStream fos = new FileOutputStream(part)) {
                        fos.flush();
                    }
                    UploadSession session = new UploadSession(id, cleanRel, size,
                            guessMime(cleanRel, mimeType), sender, senderType, clientKey, part);
                    sessions.put(id, session);
                    JSONObject res = new JSONObject()
                            .put("uploadId", id)
                            .put("offset", 0)
                            .put("totalSize", size)
                            .put("resumed", false);
                    sendJson(rawOut, 200, "OK", res);
                    return;
                }

                if (pathname.startsWith("/api/upload/")) {
                    String rest = pathname.substring("/api/upload/".length());
                    int slash = rest.indexOf('/');
                    String uploadId = slash >= 0 ? rest.substring(0, slash) : rest;
                    String sub = slash >= 0 ? rest.substring(slash + 1) : "";

                    if ("GET".equals(method) && "status".equals(sub)) {
                        UploadSession s = sessions.get(uploadId);
                        if (s == null) {
                            sendJson(rawOut, 404, "Not Found", errObj("Upload session not found"));
                            return;
                        }
                        JSONObject res = new JSONObject()
                                .put("uploadId", s.id)
                                .put("receivedBytes", s.partFile.length())
                                .put("totalSize", s.totalSize)
                                .put("name", s.name);
                        sendJson(rawOut, 200, "OK", res);
                        return;
                    }

                    if ("PUT".equals(method) && "chunk".equals(sub)) {
                        UploadSession s = sessions.get(uploadId);
                        if (s == null) {
                            sendJson(rawOut, 404, "Not Found", errObj("Upload session not found"));
                            return;
                        }
                        long currentLen = s.partFile.length();
                        long offset = currentLen;
                        String offHdr = headers.get("x-offset");
                        if (offHdr != null && !offHdr.isEmpty()) {
                            try {
                                offset = Long.parseLong(offHdr.trim());
                            } catch (NumberFormatException e) {
                                sendJson(rawOut, 400, "Bad Request", errObj("Invalid offset"));
                                return;
                            }
                        }
                        if (offset < 0) {
                            sendJson(rawOut, 400, "Bad Request", errObj("Invalid offset"));
                            return;
                        }
                        if (offset > currentLen) {
                            JSONObject err = new JSONObject()
                                    .put("error", "Offset mismatch")
                                    .put("expectedOffset", currentLen);
                            sendJson(rawOut, 409, "Conflict", err);
                            return;
                        }

                        long contentLen = parseLong(headers.get("content-length"), -1);
                        boolean chunked = headers.get("transfer-encoding") != null &&
                                headers.get("transfer-encoding").toLowerCase(Locale.US).contains("chunked");

                        long chunkBytes = writeRequestBodyToPart(rawIn, s.partFile, offset, contentLen, chunked, s);
                        long newSize = s.partFile.length();
                        maybeBroadcastProgress(s, newSize);

                        JSONObject res = new JSONObject()
                                .put("uploadId", s.id)
                                .put("receivedBytes", newSize)
                                .put("chunkBytes", chunkBytes)
                                .put("totalSize", s.totalSize);
                        sendJson(rawOut, 200, "OK", res);
                        return;
                    }

                    if ("POST".equals(method) && "complete".equals(sub)) {
                        UploadSession s = sessions.get(uploadId);
                        if (s == null) {
                            sendJson(rawOut, 404, "Not Found", errObj("Upload session not found"));
                            return;
                        }
                        long actualSize = s.partFile.length();
                        if (s.totalSize > 0 && actualSize < s.totalSize) {
                            sendJson(rawOut, 400, "Bad Request",
                                    errObj("Upload incomplete: " + actualSize + " of " + s.totalSize + " bytes"));
                            return;
                        }
                        File dest = uniqueTargetFile(s.relativePath);
                        File parent = dest.getParentFile();
                        if (parent != null) parent.mkdirs();
                        if (!s.partFile.renameTo(dest)) {
                            copyFile(s.partFile, dest);
                            s.partFile.delete();
                        }
                        String relPath = relativeToStorage(dest);
                        FileRecord rec = new FileRecord(
                                UUID.randomUUID().toString(),
                                dest.getName(),
                                relPath,
                                dest.length(),
                                guessMime(dest.getName(), s.mimeType),
                                s.sender,
                                s.senderType,
                                isoNow()
                        );
                        files.add(0, rec);
                        saveIndex();
                        sessions.remove(uploadId);
                        progressThrottle.remove(uploadId);
                        broadcast("transfer:done", new JSONObject().put("uploadId", uploadId).put("fileId", rec.id));
                        broadcast("file:added", rec.toJson());
                        sendJson(rawOut, 200, "OK", new JSONObject().put("ok", true).put("file", rec.toJson()));
                        return;
                    }

                    if ("DELETE".equals(method) && sub.isEmpty()) {
                        UploadSession s = sessions.remove(uploadId);
                        progressThrottle.remove(uploadId);
                        if (s != null && s.partFile.exists()) s.partFile.delete();
                        broadcast("transfer:done", new JSONObject().put("uploadId", uploadId).put("aborted", true));
                        sendJson(rawOut, 200, "OK", new JSONObject().put("ok", s != null));
                        return;
                    }
                }

                if ("GET".equals(method) && "/api/notes".equals(pathname)) {
                    sendJson(rawOut, 200, "OK", new JSONObject().put("notes", notesToJson()));
                    return;
                }

                if ("POST".equals(method) && "/api/notes".equals(pathname)) {
                    JSONObject body = readJsonBody(rawIn, headers);
                    String text = body.optString("text", "").trim();
                    if (text.isEmpty()) {
                        sendJson(rawOut, 400, "Bad Request", errObj("Empty note"));
                        return;
                    }
                    if (text.length() > 50000) text = text.substring(0, 50000);
                    String sender = sanitizeSegment(body.optString("sender", "Device"));
                    if (sender.isEmpty()) sender = "Device";
                    String senderType = body.optString("senderType", detectDeviceType(headers.get("user-agent")));
                    NoteRecord n = new NoteRecord(UUID.randomUUID().toString(), text, sender, senderType, isoNow());
                    notes.add(0, n);
                    while (notes.size() > 100) notes.remove(notes.size() - 1);
                    saveNotes();
                    broadcast("note:added", n.toJson());
                    sendJson(rawOut, 201, "Created", new JSONObject().put("ok", true).put("note", n.toJson()));
                    return;
                }

                if ("POST".equals(method) && "/api/notes/clear".equals(pathname)) {
                    notes.clear();
                    saveNotes();
                    broadcast("notes:cleared", new JSONObject());
                    sendJson(rawOut, 200, "OK", new JSONObject().put("ok", true));
                    return;
                }

                if ("DELETE".equals(method) && pathname.startsWith("/api/notes/")) {
                    String id = pathname.substring("/api/notes/".length());
                    NoteRecord found = null;
                    for (NoteRecord n : notes) {
                        if (n.id.equals(id)) {
                            found = n;
                            break;
                        }
                    }
                    if (found == null) {
                        sendJson(rawOut, 404, "Not Found", errObj("Note not found"));
                    } else {
                        notes.remove(found);
                        saveNotes();
                        broadcast("note:deleted", new JSONObject().put("id", id));
                        sendJson(rawOut, 200, "OK", new JSONObject().put("ok", true).put("id", id));
                    }
                    return;
                }

                sendJson(rawOut, 404, "Not Found", errObj("API route not found"));
                return;
            }

            // Static assets served from APK assets/public/
            if ("GET".equals(method) || "HEAD".equals(method)) {
                serveAsset(method, rawOut, pathname);
                return;
            }

            sendJson(rawOut, 405, "Method Not Allowed", errObj("Method not allowed"));
        } catch (Exception e) {
            // Connection reset / broken pipe during streaming is normal if client seeks/cancels
        } finally {
            if (!keepSseOpen) {
                try {
                    socket.close();
                } catch (IOException ignored) {
                }
            }
        }
    }

    private void handleSse(Socket socket, OutputStream out, Map<String, String> headers,
                           Map<String, String> query, String remoteIp, boolean isHost) throws IOException {
        String header = "HTTP/1.1 200 OK\r\n" +
                "Content-Type: text/event-stream; charset=utf-8\r\n" +
                "Cache-Control: no-cache, no-transform\r\n" +
                "Connection: keep-alive\r\n" +
                "X-Accel-Buffering: no\r\n\r\n";
        out.write(header.getBytes(StandardCharsets.US_ASCII));
        out.flush();

        String ua = headers.get("user-agent");
        String typeParam = query.get("type");
        String deviceType = ("phone".equals(typeParam) || "tablet".equals(typeParam) || "laptop".equals(typeParam))
                ? typeParam : detectDeviceType(ua);
        String deviceId = query.get("deviceId");
        if (deviceId == null || deviceId.isEmpty()) deviceId = UUID.randomUUID().toString();
        deviceId = truncate(deviceId, 80);
        String customName = query.get("name");
        if (customName != null) customName = truncate(customName.trim(), 32);
        if (customName == null || customName.isEmpty()) {
            customName = defaultDeviceName(ua, deviceType, isHost);
        }

        String clientKey = UUID.randomUUID().toString();
        SseClient client = new SseClient(clientKey, socket, out, deviceId, customName, deviceType,
                remoteIp.isEmpty() ? "local" : remoteIp, isHost, isoNow());
        sseClients.put(clientKey, client);

        try {
            reconcileFiles();
            JSONObject init = new JSONObject()
                    .put("files", filesToJson())
                    .put("notes", notesToJson())
                    .put("devices", serializeDevices())
                    .put("pinRequired", !pinCode.isEmpty());
            client.sendEvent("init", init.toString());
        } catch (JSONException ignored) {
        }

        broadcast("devices", serializeDevices());
        notifyStatus();

        // Keep thread blocked monitoring disconnect until socket closes
        try {
            InputStream in = socket.getInputStream();
            while (running && !socket.isClosed()) {
                int r = in.read();
                if (r == -1) break;
            }
        } catch (IOException ignored) {
        } finally {
            sseClients.remove(clientKey);
            client.close();
            broadcast("devices", serializeDevices());
            notifyStatus();
        }
    }

    private void sendHeartbeat() {
        byte[] ping = ": ping\n\n".getBytes(StandardCharsets.UTF_8);
        for (Map.Entry<String, SseClient> e : sseClients.entrySet()) {
            if (!e.getValue().sendRaw(ping)) {
                sseClients.remove(e.getKey());
                e.getValue().close();
            }
        }
    }

    private void broadcast(String event, Object jsonPayload) {
        String text = "event: " + event + "\ndata: " + jsonPayload.toString() + "\n\n";
        byte[] bytes = text.getBytes(StandardCharsets.UTF_8);
        for (Map.Entry<String, SseClient> e : sseClients.entrySet()) {
            if (!e.getValue().sendRaw(bytes)) {
                sseClients.remove(e.getKey());
                e.getValue().close();
            }
        }
    }

    private void maybeBroadcastProgress(UploadSession s, long receivedBytes) {
        long now = System.currentTimeMillis();
        Long last = progressThrottle.get(s.id);
        if (last == null || now - last > 300 || receivedBytes >= s.totalSize) {
            progressThrottle.put(s.id, now);
            try {
                JSONObject p = new JSONObject()
                        .put("uploadId", s.id)
                        .put("name", s.name)
                        .put("sender", s.sender)
                        .put("senderType", s.senderType)
                        .put("receivedBytes", receivedBytes)
                        .put("totalSize", s.totalSize);
                broadcast("transfer:progress", p);
            } catch (JSONException ignored) {
            }
        }
    }

    private long writeRequestBodyToPart(InputStream in, File partFile, long offset,
                                        long contentLength, boolean chunked, UploadSession session) throws IOException {
        long written = 0;
        byte[] buf = new byte[STREAM_BUF];
        try (RandomAccessFile raf = new RandomAccessFile(partFile, "rw")) {
            raf.seek(offset);
            if (chunked) {
                while (true) {
                    String sizeLine = readLineAscii(in);
                    if (sizeLine == null) break;
                    int semi = sizeLine.indexOf(';');
                    if (semi >= 0) sizeLine = sizeLine.substring(0, semi);
                    int chunkLen = Integer.parseInt(sizeLine.trim(), 16);
                    if (chunkLen == 0) {
                        readLineAscii(in);
                        break;
                    }
                    int rem = chunkLen;
                    while (rem > 0) {
                        int n = in.read(buf, 0, Math.min(buf.length, rem));
                        if (n == -1) throw new EOFException("Unexpected EOF in chunk");
                        raf.write(buf, 0, n);
                        rem -= n;
                        written += n;
                        maybeBroadcastProgress(session, offset + written);
                    }
                    readLineAscii(in); // trailing CRLF
                }
            } else if (contentLength >= 0) {
                long rem = contentLength;
                while (rem > 0) {
                    int n = in.read(buf, 0, (int) Math.min(buf.length, rem));
                    if (n == -1) break;
                    raf.write(buf, 0, n);
                    rem -= n;
                    written += n;
                    maybeBroadcastProgress(session, offset + written);
                }
            } else {
                int n;
                while ((n = in.read(buf)) != -1) {
                    raf.write(buf, 0, n);
                    written += n;
                    maybeBroadcastProgress(session, offset + written);
                }
            }
        }
        return written;
    }

    private void serveFileWithRange(String method, OutputStream out, Map<String, String> headers,
                                    File file, String filename, String mimeType, String disposition) throws IOException {
        long total = file.length();
        String disp = formatContentDisposition(disposition, filename);
        String rangeHeader = headers.get("range");
        String cache = "inline".equals(disposition) ? "private, max-age=300" : "no-store";

        if ("HEAD".equals(method)) {
            String h = "HTTP/1.1 200 OK\r\n" +
                    "Content-Type: " + mimeType + "\r\n" +
                    "Accept-Ranges: bytes\r\n" +
                    "Content-Disposition: " + disp + "\r\n" +
                    "Cache-Control: " + cache + "\r\n" +
                    "Content-Length: " + total + "\r\n" +
                    "Connection: close\r\n\r\n";
            out.write(h.getBytes(StandardCharsets.US_ASCII));
            out.flush();
            return;
        }

        if (rangeHeader != null && rangeHeader.startsWith("bytes=") && total > 0) {
            String spec = rangeHeader.substring(6).trim();
            int dash = spec.indexOf('-');
            if (dash < 0) {
                sendRangeNotSatisfiable(out, total);
                return;
            }
            String sPart = spec.substring(0, dash).trim();
            String ePart = spec.substring(dash + 1).trim();
            long start;
            long end;
            try {
                if (sPart.isEmpty() && !ePart.isEmpty()) {
                    long suffix = Long.parseLong(ePart);
                    start = Math.max(0, total - suffix);
                    end = total - 1;
                } else {
                    start = Long.parseLong(sPart);
                    end = ePart.isEmpty() ? total - 1 : Long.parseLong(ePart);
                }
            } catch (NumberFormatException e) {
                sendRangeNotSatisfiable(out, total);
                return;
            }
            if (start < 0 || start >= total || start > end) {
                sendRangeNotSatisfiable(out, total);
                return;
            }
            end = Math.min(end, total - 1);
            long len = end - start + 1;

            String h = "HTTP/1.1 206 Partial Content\r\n" +
                    "Content-Type: " + mimeType + "\r\n" +
                    "Accept-Ranges: bytes\r\n" +
                    "Content-Range: bytes " + start + "-" + end + "/" + total + "\r\n" +
                    "Content-Length: " + len + "\r\n" +
                    "Content-Disposition: " + disp + "\r\n" +
                    "Cache-Control: " + cache + "\r\n" +
                    "X-Content-Type-Options: nosniff\r\n" +
                    "Connection: close\r\n\r\n";
            out.write(h.getBytes(StandardCharsets.US_ASCII));
            out.flush();

            try (RandomAccessFile raf = new RandomAccessFile(file, "r")) {
                raf.seek(start);
                byte[] buf = new byte[STREAM_BUF];
                long rem = len;
                while (rem > 0) {
                    int n = raf.read(buf, 0, (int) Math.min(buf.length, rem));
                    if (n == -1) break;
                    out.write(buf, 0, n);
                    rem -= n;
                }
                out.flush();
            }
            return;
        }

        String h = "HTTP/1.1 200 OK\r\n" +
                "Content-Type: " + mimeType + "\r\n" +
                "Accept-Ranges: bytes\r\n" +
                "Content-Length: " + total + "\r\n" +
                "Content-Disposition: " + disp + "\r\n" +
                "Cache-Control: " + cache + "\r\n" +
                "X-Content-Type-Options: nosniff\r\n" +
                "Connection: close\r\n\r\n";
        out.write(h.getBytes(StandardCharsets.US_ASCII));
        out.flush();

        try (FileInputStream fis = new FileInputStream(file)) {
            byte[] buf = new byte[STREAM_BUF];
            int n;
            while ((n = fis.read(buf)) != -1) {
                out.write(buf, 0, n);
            }
            out.flush();
        }
    }

    private void sendRangeNotSatisfiable(OutputStream out, long total) throws IOException {
        String h = "HTTP/1.1 416 Range Not Satisfiable\r\n" +
                "Content-Range: bytes */" + total + "\r\n" +
                "Content-Length: 0\r\n" +
                "Connection: close\r\n\r\n";
        out.write(h.getBytes(StandardCharsets.US_ASCII));
        out.flush();
    }

    private void streamZipResponse(OutputStream out, Set<String> idFilter) throws IOException {
        reconcileFiles();
        List<FileRecord> selected = new ArrayList<>();
        for (FileRecord r : files) {
            if (idFilter.isEmpty() || idFilter.contains(r.id)) {
                selected.add(r);
            }
        }
        if (selected.isEmpty()) {
            sendJson(out, 404, "Not Found", errObj("No files selected"));
            return;
        }

        String stamp = new SimpleDateFormat("yyyy-MM-dd", Locale.US).format(new Date());
        String h = "HTTP/1.1 200 OK\r\n" +
                "Content-Type: application/zip\r\n" +
                "Content-Disposition: " + formatContentDisposition("attachment", "BeamDrop-" + stamp + ".zip") + "\r\n" +
                "Cache-Control: no-store\r\n" +
                "Connection: close\r\n\r\n";
        out.write(h.getBytes(StandardCharsets.US_ASCII));
        out.flush();

        ZipOutputStream zos = new ZipOutputStream(out);
        zos.setMethod(ZipOutputStream.STORED);
        Set<String> used = new HashSet<>();
        byte[] buf = new byte[STREAM_BUF];

        for (FileRecord r : selected) {
            File f = safeResolve(storageDir, r.relativePath);
            if (f == null || !f.isFile()) continue;

            String entryName = r.relativePath;
            if (used.contains(entryName)) {
                int dot = entryName.lastIndexOf('.');
                String base = dot > 0 ? entryName.substring(0, dot) : entryName;
                String ext = dot > 0 ? entryName.substring(dot) : "";
                int k = 2;
                while (used.contains(base + " (" + k + ")" + ext)) k++;
                entryName = base + " (" + k + ")" + ext;
            }
            used.add(entryName);

            CRC32 crc = new CRC32();
            long size = f.length();
            try (FileInputStream fis = new FileInputStream(f)) {
                int n;
                while ((n = fis.read(buf)) != -1) {
                    crc.update(buf, 0, n);
                }
            }

            ZipEntry ze = new ZipEntry(entryName);
            ze.setMethod(ZipEntry.STORED);
            ze.setSize(size);
            ze.setCompressedSize(size);
            ze.setCrc(crc.getValue());
            zos.putNextEntry(ze);

            try (FileInputStream fis = new FileInputStream(f)) {
                int n;
                while ((n = fis.read(buf)) != -1) {
                    zos.write(buf, 0, n);
                }
            }
            zos.closeEntry();
        }
        zos.finish();
        out.flush();
    }

    private void serveAsset(String method, OutputStream out, String pathname) throws IOException {
        String clean = "/".equals(pathname) ? "index.html" : pathname.replaceFirst("^/+", "");
        if (clean.contains("..")) {
            sendJson(out, 403, "Forbidden", errObj("Forbidden"));
            return;
        }
        String assetPath = "public/" + clean;
        byte[] data;
        try {
            data = readAssetBytes(assetPath);
        } catch (IOException e) {
            // SPA fallback
            clean = "index.html";
            data = readAssetBytes("public/index.html");
        }
        String mime = guessMime(clean);
        String cache = (clean.endsWith(".html") || clean.endsWith("sw.js")) ? "no-cache" : "public, max-age=3600";
        String h = "HTTP/1.1 200 OK\r\n" +
                "Content-Type: " + mime + "\r\n" +
                "Content-Length: " + data.length + "\r\n" +
                "Cache-Control: " + cache + "\r\n" +
                "X-Content-Type-Options: nosniff\r\n" +
                "Connection: close\r\n\r\n";
        out.write(h.getBytes(StandardCharsets.US_ASCII));
        if (!"HEAD".equals(method)) {
            out.write(data);
        }
        out.flush();
    }

    private byte[] readAssetBytes(String assetPath) throws IOException {
        try (InputStream is = assets.open(assetPath); ByteArrayOutputStream bos = new ByteArrayOutputStream()) {
            byte[] buf = new byte[16384];
            int n;
            while ((n = is.read(buf)) != -1) {
                bos.write(buf, 0, n);
            }
            return bos.toByteArray();
        }
    }

    // --- State Persistence & File Reconciliation ---
    private synchronized void loadState() {
        files.clear();
        if (indexFile.exists()) {
            try {
                JSONArray arr = new JSONArray(readFileText(indexFile));
                for (int i = 0; i < arr.length(); i++) {
                    JSONObject o = arr.getJSONObject(i);
                    files.add(new FileRecord(
                            o.getString("id"),
                            o.getString("name"),
                            o.getString("relativePath"),
                            o.optLong("size", 0),
                            o.optString("mimeType", "application/octet-stream"),
                            o.optString("sender", "Device"),
                            o.optString("senderType", "phone"),
                            o.optString("createdAt", isoNow())
                    ));
                }
            } catch (Exception ignored) {
            }
        }
        reconcileFiles();

        notes.clear();
        if (notesFile.exists()) {
            try {
                JSONArray arr = new JSONArray(readFileText(notesFile));
                for (int i = 0; i < arr.length(); i++) {
                    JSONObject o = arr.getJSONObject(i);
                    notes.add(new NoteRecord(
                            o.getString("id"),
                            o.getString("text"),
                            o.optString("sender", "Device"),
                            o.optString("senderType", "phone"),
                            o.optString("createdAt", isoNow())
                    ));
                }
            } catch (Exception ignored) {
            }
        }
    }

    private synchronized void reconcileFiles() {
        boolean changed = false;
        Set<String> known = new HashSet<>();
        for (FileRecord r : new ArrayList<>(files)) {
            File f = safeResolve(storageDir, r.relativePath);
            if (f == null || !f.isFile()) {
                files.remove(r);
                changed = true;
            } else {
                known.add(r.relativePath);
            }
        }
        scanFolder(storageDir, "", known);
        if (changed) saveIndex();
    }

    private void scanFolder(File dir, String prefix, Set<String> known) {
        File[] list = dir.listFiles();
        if (list == null) return;
        for (File f : list) {
            if (".beamdrop".equals(f.getName())) continue;
            String rel = prefix.isEmpty() ? f.getName() : (prefix + "/" + f.getName());
            if (f.isDirectory()) {
                scanFolder(f, rel, known);
            } else if (f.isFile() && !known.contains(rel)) {
                files.add(0, new FileRecord(
                        UUID.randomUUID().toString(),
                        f.getName(),
                        rel,
                        f.length(),
                        guessMime(f.getName()),
                        "Phone storage",
                        "phone",
                        isoFromMillis(f.lastModified())
                ));
                known.add(rel);
            }
        }
    }

    private synchronized void saveIndex() {
        try {
            writeFileText(indexFile, filesToJson().toString());
        } catch (IOException ignored) {
        }
    }

    private synchronized void saveNotes() {
        try {
            writeFileText(notesFile, notesToJson().toString());
        } catch (IOException ignored) {
        }
    }

    private FileRecord findFile(String id) {
        for (FileRecord r : files) {
            if (r.id.equals(id)) return r;
        }
        return null;
    }

    private FileRecord deleteFileRecord(String id) {
        FileRecord rec = findFile(id);
        if (rec == null) return null;
        files.remove(rec);
        File f = safeResolve(storageDir, rec.relativePath);
        if (f != null && f.exists()) {
            f.delete();
            File parent = f.getParentFile();
            String base = storageDir.getAbsolutePath();
            while (parent != null && parent.getAbsolutePath().startsWith(base + File.separator)) {
                String[] children = parent.list();
                if (children != null && children.length == 0) {
                    parent.delete();
                    parent = parent.getParentFile();
                } else {
                    break;
                }
            }
        }
        saveIndex();
        return rec;
    }

    private JSONArray filesToJson() {
        JSONArray arr = new JSONArray();
        for (FileRecord r : files) arr.put(r.toJson());
        return arr;
    }

    private JSONArray notesToJson() {
        JSONArray arr = new JSONArray();
        for (NoteRecord n : notes) arr.put(n.toJson());
        return arr;
    }

    private JSONArray serializeDevices() {
        Map<String, SseClient> byId = new HashMap<>();
        for (SseClient c : sseClients.values()) {
            byId.put(c.deviceId, c);
        }
        JSONArray arr = new JSONArray();
        for (SseClient c : byId.values()) {
            try {
                arr.put(new JSONObject()
                        .put("id", c.deviceId)
                        .put("name", c.deviceName)
                        .put("type", c.deviceType)
                        .put("ip", c.ip)
                        .put("isHost", c.isHost)
                        .put("connectedAt", c.connectedAt));
            } catch (JSONException ignored) {
            }
        }
        return arr;
    }

    private int getDeviceCount() {
        Set<String> ids = new HashSet<>();
        for (SseClient c : sseClients.values()) ids.add(c.deviceId);
        return ids.size();
    }

    // --- Network Interface Discovery (Hotspot Prioritized) ---
    public static List<NetAddr> listLocalAddresses(int port) {
        List<NetAddr> out = new ArrayList<>();
        Set<String> seen = new HashSet<>();
        try {
            Enumeration<NetworkInterface> ifaces = NetworkInterface.getNetworkInterfaces();
            while (ifaces != null && ifaces.hasMoreElements()) {
                NetworkInterface ni = ifaces.nextElement();
                if (!ni.isUp() || ni.isLoopback()) continue;
                String name = ni.getName() == null ? "" : ni.getName();
                Enumeration<InetAddress> addrs = ni.getInetAddresses();
                while (addrs.hasMoreElements()) {
                    InetAddress addr = addrs.nextElement();
                    if (addr instanceof Inet4Address && !addr.isLoopbackAddress()) {
                        String ip = addr.getHostAddress();
                        if (ip == null || seen.contains(ip)) continue;
                        seen.add(ip);
                        int score = scoreInterface(name, ip);
                        boolean hotspot = ip.startsWith("192.168.43.") || ip.startsWith("192.168.137.")
                                || ip.startsWith("172.20.10.") || ip.startsWith("10.42.0.")
                                || name.toLowerCase(Locale.US).startsWith("ap")
                                || name.toLowerCase(Locale.US).contains("swlan");
                        String label = getNetLabel(name, ip, hotspot);
                        out.add(new NetAddr(name, ip, label, "http://" + ip + ":" + port, score, hotspot));
                    }
                }
            }
        } catch (Exception ignored) {
        }
        Collections.sort(out, Comparator.comparingInt((NetAddr a) -> a.score).reversed());
        if (out.isEmpty()) {
            out.add(new NetAddr("localhost", "127.0.0.1", "Turn on Hotspot/Wi-Fi", "http://127.0.0.1:" + port, 0, false));
        }
        return out;
    }

    private static int scoreInterface(String name, String ip) {
        String n = name.toLowerCase(Locale.US);
        int s = 0;
        if (ip.startsWith("192.168.43.")) s += 140;
        else if (ip.startsWith("192.168.137.")) s += 130;
        else if (ip.startsWith("172.20.10.")) s += 130;
        else if (ip.startsWith("10.42.0.")) s += 120;
        else if (ip.startsWith("192.168.")) s += 90;
        else if (ip.startsWith("10.")) s += 70;
        else if (ip.startsWith("172.")) s += 55;
        if (n.contains("ap") || n.contains("swlan") || n.contains("hotspot")) s += 45;
        else if (n.contains("wlan") || n.contains("wifi")) s += 30;
        if (n.contains("rmnet") || n.contains("ccmni") || n.contains("tun") || n.contains("pdp")) s -= 100;
        return s;
    }

    private static String getNetLabel(String name, String ip, boolean hotspot) {
        if (ip.startsWith("192.168.43.") || hotspot) return "Phone Hotspot";
        if (ip.startsWith("192.168.137.")) return "Windows Hotspot";
        if (ip.startsWith("172.20.10.")) return "iPhone Hotspot";
        String n = name.toLowerCase(Locale.US);
        if (n.contains("wlan") || n.contains("wifi")) return "Wi-Fi (" + name + ")";
        return name;
    }

    private JSONArray addressesToJson(List<NetAddr> list) {
        JSONArray arr = new JSONArray();
        for (NetAddr a : list) {
            try {
                arr.put(new JSONObject()
                        .put("name", a.name)
                        .put("address", a.address)
                        .put("label", a.label)
                        .put("url", a.url)
                        .put("isHotspot", a.isHotspot));
            } catch (JSONException ignored) {
            }
        }
        return arr;
    }

    // --- Auth & Helpers ---
    private boolean isAuthorized(boolean isHost, Map<String, String> headers, Map<String, String> query) {
        if (pinCode.isEmpty() || isHost) return true;
        String tok = headers.get("x-beamdrop-token");
        if (tok == null || tok.isEmpty()) {
            String cookie = headers.get("cookie");
            if (cookie != null) {
                for (String pair : cookie.split(";")) {
                    int eq = pair.indexOf('=');
                    if (eq > 0 && "beamdrop_token".equals(pair.substring(0, eq).trim())) {
                        try {
                            tok = URLDecoder.decode(pair.substring(eq + 1).trim(), "UTF-8");
                        } catch (Exception ignored) {
                        }
                    }
                }
            }
        }
        if (tok == null || tok.isEmpty()) tok = query.get("token");
        return tok != null && validTokens.contains(tok);
    }

    private boolean constantTimeEquals(String a, String b) {
        return MessageDigest.isEqual(
                a.getBytes(StandardCharsets.UTF_8),
                b.getBytes(StandardCharsets.UTF_8)
        );
    }

    private String newToken() {
        byte[] b = new byte[24];
        random.nextBytes(b);
        StringBuilder sb = new StringBuilder();
        for (byte v : b) sb.append(String.format(Locale.US, "%02x", v));
        return sb.toString();
    }

    private static boolean isLoopback(String ip) {
        return "127.0.0.1".equals(ip) || "::1".equals(ip) || "0:0:0:0:0:0:0:1".equals(ip);
    }

    private JSONObject readJsonBody(InputStream in, Map<String, String> headers) throws IOException, JSONException {
        long len = parseLong(headers.get("content-length"), 0);
        if (len <= 0) return new JSONObject();
        if (len > 2 * 1024 * 1024) throw new IOException("JSON too large");
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        long rem = len;
        while (rem > 0) {
            int n = in.read(buf, 0, (int) Math.min(buf.length, rem));
            if (n == -1) break;
            bos.write(buf, 0, n);
            rem -= n;
        }
        String raw = bos.toString("UTF-8").trim();
        return raw.isEmpty() ? new JSONObject() : new JSONObject(raw);
    }

    private static String readLineAscii(InputStream in) throws IOException {
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        int prev = -1;
        int cur;
        while ((cur = in.read()) != -1) {
            if (cur == '\n') {
                byte[] bytes = bos.toByteArray();
                int end = (prev == '\r' && bytes.length > 0) ? bytes.length - 1 : bytes.length;
                return new String(bytes, 0, end, StandardCharsets.US_ASCII);
            }
            bos.write(cur);
            prev = cur;
        }
        return bos.size() == 0 ? null : bos.toString("US-ASCII");
    }

    private static Map<String, String> parseQuery(String q) {
        Map<String, String> map = new HashMap<>();
        if (q == null || q.isEmpty()) return map;
        for (String pair : q.split("&")) {
            int eq = pair.indexOf('=');
            if (eq > 0) {
                try {
                    map.put(URLDecoder.decode(pair.substring(0, eq), "UTF-8"),
                            URLDecoder.decode(pair.substring(eq + 1), "UTF-8"));
                } catch (Exception ignored) {
                }
            }
        }
        return map;
    }

    private static void sendJson(OutputStream out, int code, String reason, JSONObject body) throws IOException {
        sendJson(out, code, reason, body, null);
    }

    private static void sendJson(OutputStream out, int code, String reason, JSONObject body,
                                 Map<String, String> extraHeaders) throws IOException {
        byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
        StringBuilder sb = new StringBuilder();
        sb.append("HTTP/1.1 ").append(code).append(' ').append(reason).append("\r\n")
                .append("Content-Type: application/json; charset=utf-8\r\n")
                .append("Cache-Control: no-store\r\n")
                .append("Content-Length: ").append(bytes.length).append("\r\n")
                .append("Connection: close\r\n");
        if (extraHeaders != null) {
            for (Map.Entry<String, String> e : extraHeaders.entrySet()) {
                sb.append(e.getKey()).append(": ").append(e.getValue()).append("\r\n");
            }
        }
        sb.append("\r\n");
        out.write(sb.toString().getBytes(StandardCharsets.US_ASCII));
        out.write(bytes);
        out.flush();
    }

    private static JSONObject errObj(String msg) {
        JSONObject o = new JSONObject();
        try {
            o.put("error", msg);
        } catch (JSONException ignored) {
        }
        return o;
    }

    private File uniqueTargetFile(String cleanRel) {
        File candidate = safeResolve(storageDir, cleanRel);
        if (candidate == null) candidate = new File(storageDir, "file");
        if (!candidate.exists()) return candidate;

        int slash = cleanRel.lastIndexOf('/');
        String dir = slash >= 0 ? cleanRel.substring(0, slash) : "";
        String fileName = slash >= 0 ? cleanRel.substring(slash + 1) : cleanRel;
        int dot = fileName.lastIndexOf('.');
        String base = dot > 0 ? fileName.substring(0, dot) : fileName;
        String ext = dot > 0 ? fileName.substring(dot) : "";
        for (int i = 1; i < 10000; i++) {
            String name = base + " (" + i + ")" + ext;
            String rel = dir.isEmpty() ? name : (dir + "/" + name);
            File f = safeResolve(storageDir, rel);
            if (f != null && !f.exists()) return f;
        }
        return new File(storageDir, System.currentTimeMillis() + "-" + fileName);
    }

    private String relativeToStorage(File f) {
        String base = storageDir.getAbsolutePath();
        String full = f.getAbsolutePath();
        if (full.startsWith(base + File.separator)) {
            return full.substring(base.length() + 1).replace(File.separatorChar, '/');
        }
        return f.getName();
    }

    private static File safeResolve(File baseDir, String rel) {
        try {
            String baseCanon = baseDir.getCanonicalPath();
            File target = new File(baseDir, rel);
            String targetCanon = target.getCanonicalPath();
            if (targetCanon.equals(baseCanon) || targetCanon.startsWith(baseCanon + File.separator)) {
                return target;
            }
        } catch (IOException ignored) {
        }
        return null;
    }

    private static String sanitizeSegment(String raw) {
        String s = raw == null ? "" : raw.replaceAll("[\\x00-\\x1f\\x7f]", "")
                .replaceAll("[<>:\"/\\\\|?*]", "_").trim();
        while (s.endsWith(".") || s.endsWith(" ")) s = s.substring(0, s.length() - 1);
        if (s.isEmpty() || ".".equals(s) || "..".equals(s)) return "";
        return s.length() > 160 ? s.substring(0, 160) : s;
    }

    private static String sanitizeRelativePath(String raw) {
        String norm = (raw == null ? "file" : raw).replace('\\', '/');
        List<String> out = new ArrayList<>();
        for (String p : norm.split("/")) {
            String c = sanitizeSegment(p);
            if (!c.isEmpty()) out.add(c);
        }
        if (out.isEmpty()) return "unnamed_file";
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < out.size(); i++) {
            if (i > 0) sb.append('/');
            sb.append(out.get(i));
        }
        return sb.toString();
    }

    private static String formatContentDisposition(String type, String filename) {
        String clean = filename.replaceAll("[\r\n\"]", "_");
        String ascii = clean.replaceAll("[^\\x20-\\x7e]", "_");
        if (ascii.isEmpty()) ascii = "download";
        String enc;
        try {
            enc = URLEncoder.encode(clean, "UTF-8").replace("+", "%20");
        } catch (Exception e) {
            enc = ascii;
        }
        return type + "; filename=\"" + ascii + "\"; filename*=UTF-8''" + enc;
    }

    private static String detectDeviceType(String ua) {
        if (ua == null) return "device";
        String s = ua.toLowerCase(Locale.US);
        if (s.contains("ipad") || s.contains("tablet") || (s.contains("android") && !s.contains("mobile"))) {
            return "tablet";
        }
        if (s.contains("iphone") || s.contains("ipod") || s.contains("mobile")) {
            return "phone";
        }
        return "laptop";
    }

    private static String defaultDeviceName(String ua, String type, boolean isHost) {
        if (isHost) return Build.MODEL != null ? Build.MODEL : "Android Phone";
        if (ua == null) return "phone".equals(type) ? "Phone" : "Laptop";
        if (ua.contains("iPhone")) return "iPhone";
        if (ua.contains("iPad")) return "iPad";
        if (ua.contains("Windows")) return "Windows PC";
        if (ua.contains("Macintosh") || ua.contains("Mac OS")) return "Mac";
        if (ua.contains("CrOS")) return "Chromebook";
        if (ua.contains("Android")) return "Android Phone";
        if (ua.contains("Linux")) return "Linux PC";
        return "Laptop";
    }

    private static String guessMime(String name) {
        return guessMime(name, null);
    }

    private static String guessMime(String name, String fallback) {
        String lower = name == null ? "" : name.toLowerCase(Locale.US);
        int dot = lower.lastIndexOf('.');
        String ext = dot >= 0 ? lower.substring(dot) : "";
        switch (ext) {
            case ".html": case ".htm": return "text/html; charset=utf-8";
            case ".css": return "text/css; charset=utf-8";
            case ".js": case ".mjs": return "text/javascript; charset=utf-8";
            case ".json": return "application/json; charset=utf-8";
            case ".svg": return "image/svg+xml";
            case ".png": return "image/png";
            case ".jpg": case ".jpeg": return "image/jpeg";
            case ".gif": return "image/gif";
            case ".webp": return "image/webp";
            case ".avif": return "image/avif";
            case ".heic": return "image/heic";
            case ".mp4": case ".m4v": return "video/mp4";
            case ".webm": return "video/webm";
            case ".mkv": return "video/x-matroska";
            case ".mov": return "video/quicktime";
            case ".avi": return "video/x-msvideo";
            case ".3gp": return "video/3gpp";
            case ".mp3": return "audio/mpeg";
            case ".wav": return "audio/wav";
            case ".m4a": return "audio/mp4";
            case ".flac": return "audio/flac";
            case ".ogg": return "audio/ogg";
            case ".opus": return "audio/opus";
            case ".pdf": return "application/pdf";
            case ".txt": case ".md": case ".log": case ".csv": return "text/plain; charset=utf-8";
            case ".zip": return "application/zip";
            case ".apk": return "application/vnd.android.package-archive";
            default:
                return (fallback != null && !fallback.isEmpty()) ? fallback : "application/octet-stream";
        }
    }

    private static String getCategory(String name, String mime) {
        String lower = name == null ? "" : name.toLowerCase(Locale.US);
        String m = mime == null ? "" : mime.toLowerCase(Locale.US);
        if (m.startsWith("video/") || lower.matches(".*\\.(mp4|m4v|mkv|webm|mov|avi|wmv|flv|3gp|mts|ogv)$")) return "video";
        if (m.startsWith("image/") || lower.matches(".*\\.(jpg|jpeg|png|gif|webp|avif|bmp|svg|heic|heif|tif|tiff)$")) return "image";
        if (m.startsWith("audio/") || lower.matches(".*\\.(mp3|wav|flac|aac|m4a|ogg|opus|wma)$")) return "audio";
        if ("application/pdf".equals(m) || m.startsWith("text/") || lower.matches(".*\\.(pdf|doc|docx|xls|xlsx|ppt|pptx|txt|md|csv|log|json|epub)$")) return "document";
        return "other";
    }

    private static Object getPreviewType(String name, String mime) {
        String lower = name == null ? "" : name.toLowerCase(Locale.US);
        if (lower.matches(".*\\.(mp4|m4v|webm|mov|ogv|mkv|avi|3gp)$")) return "video";
        if (lower.matches(".*\\.(mp3|wav|flac|aac|m4a|ogg|opus)$")) return "audio";
        if (lower.matches(".*\\.(jpg|jpeg|png|gif|webp|avif|bmp|ico|tif|tiff)$")) return "image";
        if (lower.endsWith(".pdf")) return "pdf";
        if (lower.matches(".*\\.(txt|md|csv|log|json|xml|yaml|yml|py|js|css|html|java|kt|c|cpp|rs|go|sh|sql|srt|vtt)$")) return "text";
        return JSONObject.NULL;
    }

    private static String isoNow() {
        return isoFromMillis(System.currentTimeMillis());
    }

    private static String isoFromMillis(long ms) {
        SimpleDateFormat sdf = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US);
        sdf.setTimeZone(TimeZone.getTimeZone("UTC"));
        return sdf.format(new Date(ms));
    }

    private static long parseLong(String s, long def) {
        if (s == null || s.trim().isEmpty()) return def;
        try {
            return Long.parseLong(s.trim());
        } catch (NumberFormatException e) {
            return def;
        }
    }

    private static String truncate(String s, int max) {
        if (s == null) return "";
        return s.length() > max ? s.substring(0, max) : s;
    }

    private static void copyFile(File src, File dst) throws IOException {
        try (InputStream in = new FileInputStream(src); OutputStream out = new FileOutputStream(dst)) {
            byte[] buf = new byte[STREAM_BUF];
            int n;
            while ((n = in.read(buf)) != -1) out.write(buf, 0, n);
        }
    }

    private static String readFileText(File f) throws IOException {
        try (FileInputStream fis = new FileInputStream(f); ByteArrayOutputStream bos = new ByteArrayOutputStream()) {
            byte[] buf = new byte[8192];
            int n;
            while ((n = fis.read(buf)) != -1) bos.write(buf, 0, n);
            return bos.toString("UTF-8");
        }
    }

    private static void writeFileText(File f, String content) throws IOException {
        File tmp = new File(f.getParentFile(), f.getName() + ".tmp");
        try (FileOutputStream fos = new FileOutputStream(tmp)) {
            fos.write(content.getBytes(StandardCharsets.UTF_8));
            fos.flush();
        }
        if (!tmp.renameTo(f)) {
            copyFile(tmp, f);
            tmp.delete();
        }
    }

    // --- Models ---
    public static class NetAddr {
        public final String name, address, label, url;
        public final int score;
        public final boolean isHotspot;

        NetAddr(String name, String address, String label, String url, int score, boolean isHotspot) {
            this.name = name;
            this.address = address;
            this.label = label;
            this.url = url;
            this.score = score;
            this.isHotspot = isHotspot;
        }
    }

    public static class FileRecord {
        public final String id, name, relativePath, mimeType, sender, senderType, createdAt;
        public final long size;

        FileRecord(String id, String name, String relativePath, long size,
                   String mimeType, String sender, String senderType, String createdAt) {
            this.id = id;
            this.name = name;
            this.relativePath = relativePath;
            this.size = size;
            this.mimeType = mimeType;
            this.sender = sender;
            this.senderType = senderType;
            this.createdAt = createdAt;
        }

        JSONObject toJson() {
            JSONObject o = new JSONObject();
            try {
                o.put("id", id);
                o.put("name", name);
                o.put("relativePath", relativePath);
                o.put("size", size);
                o.put("mimeType", mimeType);
                o.put("category", getCategory(name, mimeType));
                o.put("previewType", getPreviewType(name, mimeType));
                o.put("sender", sender);
                o.put("senderType", senderType);
                o.put("createdAt", createdAt);
            } catch (JSONException ignored) {
            }
            return o;
        }
    }

    private static class NoteRecord {
        final String id, text, sender, senderType, createdAt;

        NoteRecord(String id, String text, String sender, String senderType, String createdAt) {
            this.id = id;
            this.text = text;
            this.sender = sender;
            this.senderType = senderType;
            this.createdAt = createdAt;
        }

        JSONObject toJson() {
            JSONObject o = new JSONObject();
            try {
                o.put("id", id);
                o.put("text", text);
                o.put("sender", sender);
                o.put("senderType", senderType);
                o.put("createdAt", createdAt);
            } catch (JSONException ignored) {
            }
            return o;
        }
    }

    private static class UploadSession {
        final String id, relativePath, name, mimeType, sender, senderType, clientKey;
        final long totalSize;
        final File partFile;

        UploadSession(String id, String relativePath, long totalSize, String mimeType,
                      String sender, String senderType, String clientKey, File partFile) {
            this.id = id;
            this.relativePath = relativePath;
            int slash = relativePath.lastIndexOf('/');
            this.name = slash >= 0 ? relativePath.substring(slash + 1) : relativePath;
            this.totalSize = totalSize;
            this.mimeType = mimeType;
            this.sender = sender;
            this.senderType = senderType;
            this.clientKey = clientKey;
            this.partFile = partFile;
        }
    }

    private static class SseClient {
        final String clientKey, deviceId, deviceType, ip, connectedAt;
        final boolean isHost;
        volatile String deviceName;
        final Socket socket;
        final OutputStream out;

        SseClient(String clientKey, Socket socket, OutputStream out, String deviceId,
                  String deviceName, String deviceType, String ip, boolean isHost, String connectedAt) {
            this.clientKey = clientKey;
            this.socket = socket;
            this.out = out;
            this.deviceId = deviceId;
            this.deviceName = deviceName;
            this.deviceType = deviceType;
            this.ip = ip;
            this.isHost = isHost;
            this.connectedAt = connectedAt;
        }

        synchronized boolean sendRaw(byte[] data) {
            try {
                out.write(data);
                out.flush();
                return true;
            } catch (IOException e) {
                return false;
            }
        }

        void sendEvent(String event, String json) {
            sendRaw(("event: " + event + "\ndata: " + json + "\n\n").getBytes(StandardCharsets.UTF_8));
        }

        void close() {
            try {
                socket.close();
            } catch (IOException ignored) {
            }
        }
    }
}
