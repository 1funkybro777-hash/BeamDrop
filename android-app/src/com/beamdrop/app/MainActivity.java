package com.beamdrop.app;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.DownloadManager;
import android.content.BroadcastReceiver;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.ServiceConnection;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.IBinder;
import android.text.InputType;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.DownloadListener;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import java.util.ArrayList;
import java.util.List;

public class MainActivity extends Activity {

    private static final int REQ_FILE_CHOOSER = 2001;
    private static final int REQ_PERMS = 2002;

    private BeamServerService beamService;
    private boolean bound = false;
    private String currentHotspotUrl = "http://127.0.0.1:8080";
    private boolean serverRunning = false;
    private boolean usingRemoteLaptop = false;
    private List<Uri> pendingSharedUris = new ArrayList<>();

    private WebView webView;
    private TextView urlBadge;
    private Button toggleBtn;
    private Button modeBtn;
    private ValueCallback<Uri[]> filePathCallback;

    private final ServiceConnection conn = new ServiceConnection() {
        @Override
        public void onServiceConnected(ComponentName name, IBinder service) {
            BeamServerService.LocalBinder b = (BeamServerService.LocalBinder) service;
            beamService = b.getService();
            bound = true;
            beamService.startServerForeground();
            updateUiFromService();
            webView.postDelayed(() -> {
                if (!usingRemoteLaptop) {
                    int port = beamService.getServer().getPort();
                    webView.loadUrl("http://127.0.0.1:" + port + "/");
                }
                flushPendingShares();
            }, 350);
        }

        @Override
        public void onServiceDisconnected(ComponentName name) {
            bound = false;
            beamService = null;
        }
    };

    private final BroadcastReceiver statusReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            serverRunning = intent.getBooleanExtra("running", false);
            String u = intent.getStringExtra("url");
            if (u != null && !u.isEmpty()) currentHotspotUrl = u;
            refreshTopBar();
        }
    };

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        requestNeededPermissions();
        captureShareIntent(getIntent());

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(Color.parseColor("#F4F5F7"));

        // Native compact hotspot control bar
        LinearLayout bar = new LinearLayout(this);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setBackgroundColor(Color.parseColor("#0F62FE"));
        int padH = dp(12);
        int padV = dp(8);
        bar.setPadding(padH, padV, padH, padV);

        urlBadge = new TextView(this);
        urlBadge.setText("Starting hotspot…");
        urlBadge.setTextColor(Color.WHITE);
        urlBadge.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        urlBadge.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
        urlBadge.setSingleLine(true);
        urlBadge.setPadding(dp(8), dp(6), dp(8), dp(6));
        GradientDrawable badgeBg = new GradientDrawable();
        badgeBg.setColor(Color.parseColor("#26FFFFFF"));
        badgeBg.setCornerRadius(dp(99));
        urlBadge.setBackground(badgeBg);
        urlBadge.setOnClickListener(v -> copyHotspotUrl());

        LinearLayout.LayoutParams badgeLp = new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        badgeLp.setMarginEnd(dp(6));
        bar.addView(urlBadge, badgeLp);

        modeBtn = makeBarButton("Laptop URL");
        modeBtn.setOnClickListener(v -> showConnectLaptopDialog());
        LinearLayout.LayoutParams modeLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, dp(34));
        modeLp.setMarginEnd(dp(6));
        bar.addView(modeBtn, modeLp);

        toggleBtn = makeBarButton("ON");
        toggleBtn.setOnClickListener(v -> toggleServer());
        LinearLayout.LayoutParams togLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, dp(34));
        bar.addView(toggleBtn, togLp);

        root.addView(bar, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        // Embedded WebView showing the exact BeamDrop offline UI
        webView = new WebView(this);
        WebSettings ws = webView.getSettings();
        ws.setJavaScriptEnabled(true);
        ws.setDomStorageEnabled(true);
        ws.setAllowFileAccess(true);
        ws.setAllowContentAccess(true);
        ws.setMediaPlaybackRequiresUserGesture(false);
        ws.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        ws.setCacheMode(WebSettings.LOAD_NO_CACHE);

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                String scheme = uri.getScheme();
                if ("http".equals(scheme) || "https".equals(scheme)) {
                    return false;
                }
                return true;
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView wv, ValueCallback<Uri[]> cb,
                                             FileChooserParams params) {
                if (filePathCallback != null) {
                    filePathCallback.onReceiveValue(null);
                }
                filePathCallback = cb;
                Intent intent;
                try {
                    intent = params.createIntent();
                    intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                    startActivityForResult(intent, REQ_FILE_CHOOSER);
                } catch (Exception e) {
                    Intent fallback = new Intent(Intent.ACTION_GET_CONTENT);
                    fallback.addCategory(Intent.CATEGORY_OPENABLE);
                    fallback.setType("*/*");
                    fallback.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                    startActivityForResult(Intent.createChooser(fallback, "Select files or videos"), REQ_FILE_CHOOSER);
                }
                return true;
            }
        });

        webView.setDownloadListener(new DownloadListener() {
            @Override
            public void onDownloadStart(String url, String userAgent, String contentDisposition,
                                        String mimetype, long contentLength) {
                try {
                    DownloadManager.Request req = new DownloadManager.Request(Uri.parse(url));
                    String filename = URLUtil.guessFileName(url, contentDisposition, mimetype);
                    req.setTitle(filename);
                    req.setDescription("Downloading via BeamDrop Hotspot");
                    req.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
                    req.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, "BeamDrop/" + filename);
                    DownloadManager dm = (DownloadManager) getSystemService(DOWNLOAD_SERVICE);
                    if (dm != null) {
                        dm.enqueue(req);
                        Toast.makeText(MainActivity.this, "Saving " + filename + " to Downloads/BeamDrop", Toast.LENGTH_SHORT).show();
                    }
                } catch (Exception e) {
                    Toast.makeText(MainActivity.this, "Download failed: " + e.getMessage(), Toast.LENGTH_SHORT).show();
                }
            }
        });

        root.addView(webView, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        setContentView(root);

        // Start & bind foreground hotspot service
        Intent svcIntent = new Intent(this, BeamServerService.class);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            startForegroundService(svcIntent);
        } else {
            startService(svcIntent);
        }
        bindService(svcIntent, conn, Context.BIND_AUTO_CREATE);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        captureShareIntent(intent);
        flushPendingShares();
    }

    @Override
    protected void onResume() {
        super.onResume();
        IntentFilter filter = new IntentFilter(BeamServerService.ACTION_STATUS);
        if (Build.VERSION.SDK_INT >= 33) {
            registerReceiver(statusReceiver, filter, Context.RECEIVER_NOT_EXPORTED);
        } else {
            registerReceiver(statusReceiver, filter);
        }
        updateUiFromService();
    }

    @Override
    protected void onPause() {
        super.onPause();
        try {
            unregisterReceiver(statusReceiver);
        } catch (IllegalArgumentException ignored) {
        }
    }

    private void updateUiFromService() {
        if (bound && beamService != null && beamService.getServer() != null) {
            serverRunning = beamService.getServer().isRunning();
            currentHotspotUrl = beamService.getServer().getPrimaryUrl();
            refreshTopBar();
        }
    }

    private void refreshTopBar() {
        if (usingRemoteLaptop) {
            urlBadge.setText("Connected to laptop");
            modeBtn.setText("Phone Host");
        } else if (serverRunning) {
            urlBadge.setText(currentHotspotUrl.replace("http://", "") + "  (copy)");
            modeBtn.setText("Laptop URL");
        } else {
            urlBadge.setText("Server stopped");
            modeBtn.setText("Laptop URL");
        }
        toggleBtn.setText(serverRunning ? "ON" : "OFF");
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(serverRunning ? Color.parseColor("#059669") : Color.parseColor("#4B5563"));
        bg.setCornerRadius(dp(99));
        toggleBtn.setBackground(bg);
    }

    private void copyHotspotUrl() {
        ClipboardManager cm = (ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
        if (cm != null) {
            cm.setPrimaryClip(ClipData.newPlainText("BeamDrop URL", currentHotspotUrl));
            Toast.makeText(this, "Copied " + currentHotspotUrl, Toast.LENGTH_SHORT).show();
        }
    }

    private void toggleServer() {
        if (!bound || beamService == null) return;
        if (serverRunning) {
            beamService.stopServerAndSelf();
            serverRunning = false;
            refreshTopBar();
            Toast.makeText(this, "BeamDrop server stopped", Toast.LENGTH_SHORT).show();
        } else {
            Intent svc = new Intent(this, BeamServerService.class);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                startForegroundService(svc);
            } else {
                startService(svc);
            }
            beamService.startServerForeground();
            serverRunning = true;
            usingRemoteLaptop = false;
            webView.postDelayed(() -> {
                updateUiFromService();
                webView.loadUrl("http://127.0.0.1:" + beamService.getServer().getPort() + "/");
            }, 350);
        }
    }

    private void showConnectLaptopDialog() {
        if (usingRemoteLaptop) {
            usingRemoteLaptop = false;
            refreshTopBar();
            int p = (bound && beamService != null) ? beamService.getServer().getPort() : 8080;
            webView.loadUrl("http://127.0.0.1:" + p + "/");
            Toast.makeText(this, "Switched back to Phone Host mode", Toast.LENGTH_SHORT).show();
            return;
        }
        final EditText input = new EditText(this);
        input.setHint("e.g. http://192.168.43.15:8080");
        input.setInputType(InputType.TYPE_TEXT_VARIATION_URI);
        input.setText("http://192.168.");
        input.setSelection(input.getText().length());
        int pad = dp(18);
        LinearLayout wrap = new LinearLayout(this);
        wrap.setPadding(pad, dp(8), pad, 0);
        wrap.addView(input, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        new AlertDialog.Builder(this)
                .setTitle("Connect to Laptop BeamDrop")
                .setMessage("Enter the URL shown on your laptop screen when both devices share the same Wi-Fi hotspot.")
                .setView(wrap)
                .setPositiveButton("Connect", (d, w) -> {
                    String target = input.getText().toString().trim();
                    if (!target.startsWith("http://") && !target.startsWith("https://")) {
                        target = "http://" + target;
                    }
                    usingRemoteLaptop = true;
                    refreshTopBar();
                    webView.loadUrl(target);
                })
                .setNegativeButton("Cancel", null)
                .show();
    }

    private void captureShareIntent(Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        if (Intent.ACTION_SEND.equals(action)) {
            Uri uri = intent.getParcelableExtra(Intent.EXTRA_STREAM);
            if (uri != null) pendingSharedUris.add(uri);
        } else if (Intent.ACTION_SEND_MULTIPLE.equals(action)) {
            ArrayList<Uri> list = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
            if (list != null) pendingSharedUris.addAll(list);
        }
    }

    private void flushPendingShares() {
        if (!bound || beamService == null || pendingSharedUris.isEmpty()) return;
        final List<Uri> batch = new ArrayList<>(pendingSharedUris);
        pendingSharedUris.clear();
        Toast.makeText(this, "Adding " + batch.size() + " shared item(s) to BeamDrop…", Toast.LENGTH_SHORT).show();
        beamService.importUrisAsync(batch, (ok, total) -> runOnUiThread(() ->
                Toast.makeText(MainActivity.this, "Ready to share " + ok + " of " + total + " file(s)!", Toast.LENGTH_SHORT).show()
        ));
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == REQ_FILE_CHOOSER) {
            if (filePathCallback == null) return;
            Uri[] results = null;
            if (resultCode == Activity.RESULT_OK && data != null) {
                ClipData clip = data.getClipData();
                if (clip != null && clip.getItemCount() > 0) {
                    results = new Uri[clip.getItemCount()];
                    for (int i = 0; i < clip.getItemCount(); i++) {
                        results[i] = clip.getItemAt(i).getUri();
                    }
                } else if (data.getData() != null) {
                    results = new Uri[]{data.getData()};
                }
            }
            filePathCallback.onReceiveValue(results);
            filePathCallback = null;
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    @Override
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
        } else {
            moveTaskToBack(true);
        }
    }

    @Override
    protected void onDestroy() {
        if (bound) {
            unbindService(conn);
            bound = false;
        }
        if (webView != null) {
            webView.destroy();
        }
        super.onDestroy();
    }

    private void requestNeededPermissions() {
        List<String> perms = new ArrayList<>();
        if (Build.VERSION.SDK_INT >= 33) {
            if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                perms.add(Manifest.permission.POST_NOTIFICATIONS);
            }
            if (checkSelfPermission(Manifest.permission.READ_MEDIA_VIDEO) != PackageManager.PERMISSION_GRANTED) {
                perms.add(Manifest.permission.READ_MEDIA_VIDEO);
            }
            if (checkSelfPermission(Manifest.permission.READ_MEDIA_IMAGES) != PackageManager.PERMISSION_GRANTED) {
                perms.add(Manifest.permission.READ_MEDIA_IMAGES);
            }
            if (checkSelfPermission(Manifest.permission.READ_MEDIA_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                perms.add(Manifest.permission.READ_MEDIA_AUDIO);
            }
        } else {
            if (checkSelfPermission(Manifest.permission.READ_EXTERNAL_STORAGE) != PackageManager.PERMISSION_GRANTED) {
                perms.add(Manifest.permission.READ_EXTERNAL_STORAGE);
            }
            if (Build.VERSION.SDK_INT <= 29 &&
                    checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE) != PackageManager.PERMISSION_GRANTED) {
                perms.add(Manifest.permission.WRITE_EXTERNAL_STORAGE);
            }
        }
        if (!perms.isEmpty()) {
            requestPermissions(perms.toArray(new String[0]), REQ_PERMS);
        }
    }

    private Button makeBarButton(String label) {
        Button b = new Button(this);
        b.setText(label);
        b.setAllCaps(false);
        b.setTextColor(Color.WHITE);
        b.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
        b.setTypeface(Typeface.DEFAULT_BOLD);
        b.setMinimumWidth(0);
        b.setMinWidth(0);
        b.setPadding(dp(10), 0, dp(10), 0);
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(Color.parseColor("#33FFFFFF"));
        bg.setCornerRadius(dp(99));
        b.setBackground(bg);
        return b;
    }

    private int dp(int value) {
        return (int) TypedValue.applyDimension(
                TypedValue.COMPLEX_UNIT_DIP, value, getResources().getDisplayMetrics());
    }
}
