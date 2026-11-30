package app.ecoute.frenchlistening;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.media.MediaMetadata;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.os.Build;
import android.os.Bundle;
import android.os.IBinder;
import android.util.Log;

import java.lang.ref.WeakReference;

/**
 * 把 WebView 里唯一的音频播放器映射成系统媒体会话与媒体通知。
 *
 * <p>页面不直接创建第二个播放器，只用快照描述当前声音（标题、时长、进度、
 * 播放状态）。本服务持有 {@link MediaSession}、媒体风格通知和前台服务，
 * 通知/锁屏/耳机键的操作再以 {@code ecoute:media-action} 事件交回页面执行。</p>
 *
 * <p>服务不导出，只由 {@link MainActivity} 用应用内部 Intent 启动；快照在
 * 页面里由注入的桥接脚本发往本机源，原生层拦截后才会到达这里。</p>
 */
public final class MediaPlaybackService extends Service {
    static final String ACTION_UPDATE = "app.ecoute.frenchlistening.action.MEDIA_UPDATE";
    static final String ACTION_STOP = "app.ecoute.frenchlistening.action.MEDIA_STOP";
    static final String ACTION_PLAY = "app.ecoute.frenchlistening.action.MEDIA_PLAY";
    static final String ACTION_PAUSE = "app.ecoute.frenchlistening.action.MEDIA_PAUSE";
    static final String ACTION_SEEK_BACKWARD = "app.ecoute.frenchlistening.action.MEDIA_SEEK_BACKWARD";
    static final String ACTION_SEEK_FORWARD = "app.ecoute.frenchlistening.action.MEDIA_SEEK_FORWARD";

    private static final String TAG = "EcouteMedia";
    private static final String CHANNEL_ID = "ecoute_playback";
    private static final int NOTIFICATION_ID = 0xEC0A;
    private static final long MAX_MEDIA_MS = 24L * 60L * 60L * 1000L;

    private static final Object INSTANCE_LOCK = new Object();
    private static final Object START_LOCK = new Object();
    private static volatile WeakReference<MediaPlaybackService> instance = new WeakReference<>(null);
    private static volatile WeakReference<Listener> listener = new WeakReference<>(null);
    /** 首次 startForegroundService 之后、服务 onStartCommand 之前的最新快照。 */
    private static boolean startRequested;
    private static Snapshot pendingSnapshot;

    private static final class Snapshot {
        final String state;
        final String title;
        final String artist;
        final long durationMs;
        final long positionMs;
        final float rate;

        Snapshot(String state, String title, String artist,
                 long durationMs, long positionMs, float rate) {
            this.state = state;
            this.title = title;
            this.artist = artist;
            this.durationMs = durationMs;
            this.positionMs = positionMs;
            this.rate = rate;
        }
    }

    private MediaSession session;
    private NotificationManager notificationManager;
    private boolean foreground;
    private volatile boolean stopping;

    private String mediaState = "none";
    private String mediaTitle = "";
    private String mediaArtist = "";
    private long mediaDurationMs;
    private long mediaPositionMs;
    private float mediaRate = 1f;

    /** 媒体会话命令的接收方（MainActivity）；页面不可用时由接收方丢弃。 */
    interface Listener {
        void onMediaAction(String action, double seekTimeSeconds);
    }

    static void setListener(Listener value) {
        listener = new WeakReference<>(value);
    }

    static boolean hasSession() {
        MediaPlaybackService live = instance.get();
        if (live != null && !live.stopping) return true;
        synchronized (START_LOCK) {
            return startRequested;
        }
    }

    /**
     * 页面快照：state 为 playing/paused/none，时长与进度以毫秒计。
     * 服务已存在时直接在主线程更新会话/通知，不重复经过 startForegroundService；
     * 只有首次播放才启动前台服务，启动完成前到达的快照保留最新一条。
     */
    static void update(Context context, String state, String title, String artist,
                       long durationMs, long positionMs, float rate) {
        Snapshot snapshot = new Snapshot(state, title, artist, durationMs, positionMs, rate);
        MediaPlaybackService live = instance.get();
        if (live != null) {
            // 服务正在收尾时丢弃本帧，等 onDestroy 后由下一帧重新启动。
            if (!live.stopping) {
                live.applySnapshot(snapshot);
                // 若 onStartCommand 尚未消费首帧，直接更新后不再回放更旧的快照。
                synchronized (START_LOCK) {
                    pendingSnapshot = null;
                }
            }
            return;
        }

        boolean shouldStart;
        synchronized (START_LOCK) {
            pendingSnapshot = snapshot;
            shouldStart = !startRequested;
            if (shouldStart) startRequested = true;
        }
        if (!shouldStart) return;

        Intent intent = new Intent(context, MediaPlaybackService.class).setAction(ACTION_UPDATE);
        if (!startSafely(context, intent)) {
            synchronized (START_LOCK) {
                pendingSnapshot = null;
                startRequested = false;
            }
        }
    }

    /**
     * 停止服务。存在活实例时直接在主线程收尾；仅当首个启动尚未完成时，
     * 才用 ACTION_STOP 让前台服务先满足契约再退出。
     */
    static void stop(Context context) {
        MediaPlaybackService live = instance.get();
        if (live != null) {
            live.stopPlayback();
            return;
        }
        boolean starting;
        synchronized (START_LOCK) {
            starting = startRequested;
            startRequested = false;
            pendingSnapshot = null;
        }
        Intent intent = new Intent(context, MediaPlaybackService.class);
        if (starting) {
            if (!startSafely(context, intent.setAction(ACTION_STOP))) {
                context.stopService(intent);
            }
        } else {
            context.stopService(intent);
        }
    }

    private static boolean startSafely(Context context, Intent intent) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent);
            } else {
                context.startService(intent);
            }
            return true;
        } catch (RuntimeException error) {
            // 后台限制或系统拒绝：音频继续由 WebView 播放，只是没有系统通知。
            Log.w(TAG, "媒体服务启动失败：" + error.getClass().getSimpleName());
            return false;
        }
    }

    private static Snapshot takePendingSnapshot() {
        synchronized (START_LOCK) {
            Snapshot snapshot = pendingSnapshot;
            pendingSnapshot = null;
            return snapshot;
        }
    }

    @Override
    public void onCreate() {
        super.onCreate();
        notificationManager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        createChannel();

        session = new MediaSession(this, "ecoute");
        session.setFlags(MediaSession.FLAG_HANDLES_MEDIA_BUTTONS
                | MediaSession.FLAG_HANDLES_TRANSPORT_CONTROLS);
        session.setCallback(new SessionCallback());
        session.setActive(true);

        synchronized (INSTANCE_LOCK) {
            instance = new WeakReference<>(this);
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null) return START_NOT_STICKY;
        String action = intent.getAction();
        if (stopping) return START_NOT_STICKY;
        if (ACTION_UPDATE.equals(action)) {
            Snapshot snapshot = takePendingSnapshot();
            if (listener.get() == null) {
                // 页面已经销毁：没有可控制的播放器，立即收掉通知。
                if (!foreground) startForegroundNow(buildNotification());
                stopPlayback();
                return START_NOT_STICKY;
            }
            if (snapshot != null) {
                applySnapshot(snapshot);
            } else if (!foreground) {
                // 启动时没有快照也要先进入前台，避免 5 秒契约告警。
                startForegroundNow(buildNotification());
            }
        } else if (ACTION_STOP.equals(action)) {
            // 若本次实例来自 startForegroundService，先满足前台服务契约再退出。
            if (!foreground) startForegroundNow(buildNotification());
            stopPlayback();
        } else if (ACTION_PLAY.equals(action)) {
            if (prepareMediaAction()) dispatch("play", 0d);
        } else if (ACTION_PAUSE.equals(action)) {
            if (prepareMediaAction()) dispatch("pause", 0d);
        } else if (ACTION_SEEK_BACKWARD.equals(action)) {
            if (prepareMediaAction()) dispatch("seek-backward", 0d);
        } else if (ACTION_SEEK_FORWARD.equals(action)) {
            if (prepareMediaAction()) dispatch("seek-forward", 0d);
        }
        return START_NOT_STICKY;
    }

    private void applySnapshot(Snapshot snapshot) {
        String normalized = snapshot.state == null ? "none" : snapshot.state;
        if (!"playing".equals(normalized) && !"paused".equals(normalized)
                && !"none".equals(normalized)) {
            return;
        }
        if ("none".equals(normalized)) {
            if (!foreground) {
                // 该实例可能由 startForegroundService 创建，先进入前台再清理。
                startForegroundNow(buildNotification());
            }
            stopPlayback();
            return;
        }

        mediaState = normalized;
        mediaTitle = snapshot.title == null ? "" : snapshot.title;
        mediaArtist = snapshot.artist == null ? "" : snapshot.artist;
        mediaDurationMs = clampMs(snapshot.durationMs);
        mediaPositionMs = clampMs(snapshot.positionMs);
        if (mediaDurationMs > 0 && mediaPositionMs > mediaDurationMs) {
            mediaPositionMs = mediaDurationMs;
        }
        mediaRate = Float.isFinite(snapshot.rate)
                ? Math.max(0.25f, Math.min(4f, snapshot.rate)) : 1f;

        updateSession();
        Notification notification = buildNotification();
        if (!foreground) {
            startForegroundNow(notification);
        } else if (notificationManager != null) {
            notificationManager.notify(NOTIFICATION_ID, notification);
        }
    }

    private static long clampMs(long value) {
        if (value < 0) return 0L;
        return Math.min(value, MAX_MEDIA_MS);
    }

    private void startForegroundNow(Notification notification) {
        if (foreground) return;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(NOTIFICATION_ID, notification,
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
            } else {
                startForeground(NOTIFICATION_ID, notification);
            }
            foreground = true;
        } catch (RuntimeException error) {
            Log.w(TAG, "媒体通知启动失败：" + error.getClass().getSimpleName());
        }
    }

    private void updateSession() {
        if (session == null) return;
        boolean playing = "playing".equals(mediaState);

        MediaMetadata.Builder metadata = new MediaMetadata.Builder()
                .putString(MediaMetadata.METADATA_KEY_TITLE,
                        mediaTitle.isEmpty() ? getString(R.string.app_name) : mediaTitle)
                .putString(MediaMetadata.METADATA_KEY_ARTIST, mediaArtist);
        if (mediaDurationMs > 0) {
            metadata.putLong(MediaMetadata.METADATA_KEY_DURATION, mediaDurationMs);
        }
        session.setMetadata(metadata.build());

        long actions = PlaybackState.ACTION_PLAY
                | PlaybackState.ACTION_PAUSE
                | PlaybackState.ACTION_PLAY_PAUSE
                | PlaybackState.ACTION_SEEK_TO
                | PlaybackState.ACTION_FAST_FORWARD
                | PlaybackState.ACTION_REWIND
                | PlaybackState.ACTION_STOP;
        PlaybackState.Builder state = new PlaybackState.Builder()
                .setActions(actions)
                // Android 13+ 的系统媒体卡片从 PlaybackState.CustomAction 取按钮位；
                // REWIND/FAST_FORWARD 只用于媒体键回调，请勿替代这两个槽位。
                .addCustomAction(new PlaybackState.CustomAction.Builder(
                        ACTION_SEEK_BACKWARD, getString(R.string.media_rewind),
                        android.R.drawable.ic_media_rew).build())
                .addCustomAction(new PlaybackState.CustomAction.Builder(
                        ACTION_SEEK_FORWARD, getString(R.string.media_forward),
                        android.R.drawable.ic_media_ff).build())
                .setState(playing ? PlaybackState.STATE_PLAYING : PlaybackState.STATE_PAUSED,
                        mediaPositionMs, playing ? mediaRate : 0f);
        session.setPlaybackState(state.build());
    }

    private Notification buildNotification() {
        Intent openIntent = new Intent(this, MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent contentIntent = PendingIntent.getActivity(this, 0, openIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        boolean playing = "playing".equals(mediaState);
        Notification.Builder builder;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            builder = new Notification.Builder(this, CHANNEL_ID);
        } else {
            builder = new Notification.Builder(this);
        }
        builder.setSmallIcon(R.drawable.ic_stat_ecoute)
                .setContentTitle(mediaTitle.isEmpty() ? getString(R.string.app_name) : mediaTitle)
                .setContentText(mediaArtist)
                .setContentIntent(contentIntent)
                .setCategory(Notification.CATEGORY_TRANSPORT)
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .setColor(getColor(R.color.launch_ink))
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setShowWhen(false)
                .addAction(android.R.drawable.ic_media_rew, getString(R.string.media_rewind),
                        playbackIntent(ACTION_SEEK_BACKWARD))
                .addAction(playing ? android.R.drawable.ic_media_pause : android.R.drawable.ic_media_play,
                        getString(playing ? R.string.media_pause : R.string.media_play),
                        playbackIntent(playing ? ACTION_PAUSE : ACTION_PLAY))
                .addAction(android.R.drawable.ic_media_ff, getString(R.string.media_forward),
                        playbackIntent(ACTION_SEEK_FORWARD))
                .setStyle(new Notification.MediaStyle()
                        .setMediaSession(session.getSessionToken())
                        .setShowActionsInCompactView(0, 1, 2));
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE);
        }
        return builder.build();
    }

    private PendingIntent playbackIntent(String action) {
        Intent intent = new Intent(this, MediaPlaybackService.class).setAction(action);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            return PendingIntent.getForegroundService(this, action.hashCode(), intent, flags);
        }
        return PendingIntent.getService(this, action.hashCode(), intent, flags);
    }

    /** 通知动作到达时确保前台服务契约成立，并确认页面仍可接收命令。 */
    private boolean prepareMediaAction() {
        if (listener.get() == null) {
            if (!foreground) startForegroundNow(buildNotification());
            stopPlayback();
            return false;
        }
        if (!foreground) startForegroundNow(buildNotification());
        return true;
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || notificationManager == null) return;
        NotificationChannel channel = new NotificationChannel(CHANNEL_ID,
                getString(R.string.media_channel_name), NotificationManager.IMPORTANCE_LOW);
        channel.setDescription(getString(R.string.media_channel_description));
        channel.setShowBadge(false);
        channel.setSound(null, null);
        channel.enableVibration(false);
        channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        notificationManager.createNotificationChannel(channel);
    }

    private void dispatch(String action, double seekTimeSeconds) {
        Listener target = listener.get();
        if (target != null) target.onMediaAction(action, seekTimeSeconds);
    }

    private void stopPlayback() {
        stopping = true;
        synchronized (START_LOCK) {
            startRequested = false;
            pendingSnapshot = null;
        }
        if (!foreground) {
            // 刚由 startForegroundService 创建就收到停止：先满足前台契约再退出。
            startForegroundNow(buildNotification());
        }
        if (session != null) session.setActive(false);
        if (foreground) {
            stopForeground(STOP_FOREGROUND_REMOVE);
            foreground = false;
        }
        if (notificationManager != null) notificationManager.cancel(NOTIFICATION_ID);
        stopSelf();
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        stopPlayback();
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public void onDestroy() {
        synchronized (INSTANCE_LOCK) {
            if (instance.get() == this) {
                instance = new WeakReference<>(null);
                synchronized (START_LOCK) {
                    startRequested = false;
                    pendingSnapshot = null;
                }
            }
        }
        if (session != null) {
            session.setCallback(null);
            session.setActive(false);
            session.release();
            session = null;
        }
        if (foreground) {
            stopForeground(STOP_FOREGROUND_REMOVE);
            foreground = false;
        }
        if (notificationManager != null) notificationManager.cancel(NOTIFICATION_ID);
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private final class SessionCallback extends MediaSession.Callback {
        @Override
        public void onPlay() {
            dispatch("play", 0d);
        }

        @Override
        public void onPause() {
            dispatch("pause", 0d);
        }

        @Override
        public void onStop() {
            dispatch("pause", 0d);
        }

        @Override
        public void onSeekTo(long positionMs) {
            dispatch("seek", Math.max(0L, positionMs) / 1000d);
        }

        @Override
        public void onCustomAction(String action, Bundle extras) {
            // 系统媒体卡片上的 −10/+10 按钮，与通知动作、媒体键走同一事件契约。
            if (ACTION_SEEK_BACKWARD.equals(action)) {
                dispatch("seek-backward", 0d);
            } else if (ACTION_SEEK_FORWARD.equals(action)) {
                dispatch("seek-forward", 0d);
            }
        }

        @Override
        public void onRewind() {
            dispatch("seek-backward", 0d);
        }

        @Override
        public void onFastForward() {
            dispatch("seek-forward", 0d);
        }
    }
}
