package com.beamdrop.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.net.Uri;
import android.os.Binder;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;

import java.io.IOException;
import java.util.List;

public class BeamServerService extends Service {

    public static final String CHANNEL_ID = "beamdrop_server";
    public static final int NOTIF_ID = 1001;
    public static final String ACTION_STOP = "com.beamdrop.app.STOP";
    public static final String ACTION_STATUS = "com.beamdrop.app.STATUS";

    private final IBinder binder = new LocalBinder();
    private BeamHttpServer server;
    private PowerManager.WakeLock wakeLock;

    public class LocalBinder extends Binder {
        public BeamServerService getService() {
            return BeamServerService.this;
        }
    }

    @Override
    public void onCreate() {
        super.onCreate();
        createChannel();
        server = new BeamHttpServer(this);
        server.setStatusListener((running, url, devices) -> {
            updateNotification(running, url, devices);
            Intent b = new Intent(ACTION_STATUS);
            b.setPackage(getPackageName());
            b.putExtra("running", running);
            b.putExtra("url", url);
            b.putExtra("devices", devices);
            sendBroadcast(b);
        });
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            stopServerAndSelf();
            return START_NOT_STICKY;
        }
        startServerForeground();
        return START_STICKY;
    }

    public BeamHttpServer getServer() {
        return server;
    }

    public void startServerForeground() {
        Notification notif = buildNotification("Starting BeamDrop…", 0);
        if (Build.VERSION.SDK_INT >= 34) {
            startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        } else {
            startForeground(NOTIF_ID, notif);
        }

        if (wakeLock == null) {
            PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
            if (pm != null) {
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "BeamDrop::HotspotTransfer");
                wakeLock.setReferenceCounted(false);
            }
        }
        if (wakeLock != null && !wakeLock.isHeld()) {
            wakeLock.acquire(6 * 60 * 60 * 1000L); // up to 6 hours for huge transfers
        }

        if (!server.isRunning()) {
            new Thread(() -> {
                try {
                    server.start();
                } catch (IOException e) {
                    updateNotification(false, "Port error: " + e.getMessage(), 0);
                }
            }, "BeamDrop-Starter").start();
        } else {
            updateNotification(true, server.getPrimaryUrl(), 0);
        }
    }

    public void stopServerAndSelf() {
        if (server != null) server.stop();
        if (wakeLock != null && wakeLock.isHeld()) {
            wakeLock.release();
        }
        stopForeground(true);
        stopSelf();
    }

    public void importUrisAsync(final List<Uri> uris, final ImportCallback cb) {
        new Thread(() -> {
            int ok = 0;
            for (Uri uri : uris) {
                try {
                    server.importSharedUri(uri);
                    ok++;
                } catch (Exception ignored) {
                }
            }
            if (cb != null) cb.onComplete(ok, uris.size());
        }, "BeamDrop-Import").start();
    }

    public interface ImportCallback {
        void onComplete(int imported, int total);
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel ch = new NotificationChannel(
                    CHANNEL_ID,
                    "BeamDrop Hotspot Server",
                    NotificationManager.IMPORTANCE_LOW
            );
            ch.setDescription("Keeps offline Wi-Fi hotspot transfers running in the background");
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm != null) nm.createNotificationChannel(ch);
        }
    }

    private Notification buildNotification(String text, int devices) {
        Intent openIntent = new Intent(this, MainActivity.class);
        openIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int piFlags = Build.VERSION.SDK_INT >= 23
                ? PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
                : PendingIntent.FLAG_UPDATE_CURRENT;
        PendingIntent openPi = PendingIntent.getActivity(this, 0, openIntent, piFlags);

        Intent stopIntent = new Intent(this, BeamServerService.class);
        stopIntent.setAction(ACTION_STOP);
        PendingIntent stopPi = PendingIntent.getService(this, 1, stopIntent, piFlags);

        String title = devices > 0
                ? "BeamDrop Active · " + devices + " connected"
                : "BeamDrop Hotspot Server Active";

        Notification.Builder builder = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? new Notification.Builder(this, CHANNEL_ID)
                : new Notification.Builder(this);

        return builder
                .setContentTitle(title)
                .setContentText(text)
                .setSmallIcon(android.R.drawable.stat_sys_upload_done)
                .setContentIntent(openPi)
                .setOngoing(true)
                .addAction(new Notification.Action.Builder(
                        android.R.drawable.ic_menu_close_clear_cancel, "Stop", stopPi
                ).build())
                .build();
    }

    private void updateNotification(boolean running, String url, int devices) {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (nm != null && running) {
            nm.notify(NOTIF_ID, buildNotification("Open " + url + " on laptop", devices));
        }
    }

    @Override
    public IBinder onBind(Intent intent) {
        return binder;
    }

    @Override
    public void onDestroy() {
        if (server != null) server.stop();
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        super.onDestroy();
    }
}
