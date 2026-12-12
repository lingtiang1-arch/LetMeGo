package com.whale.aitavern;

import android.app.Activity;
import android.hardware.display.DisplayManager;
import android.os.Build;
import android.util.Log;
import android.view.Display;
import android.view.Surface;
import android.view.SurfaceView;
import android.view.TextureView;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.webkit.WebView;

/**
 * 向系统申请高刷新率（90Hz / 120Hz）。
 *
 * 现实情况（据 Android 35 SDK 核实）：
 *   - Window 上没有公开的 setFrameRate()，那个 API 是我记错了，不存在。
 *   - 公开可用的只有两条：
 *       ① WindowManager.LayoutParams.preferredRefreshRate（float 字段，老 API，多数机型仍读）
 *       ② Surface.setFrameRate(float, int)（Android 11+，需要拿到实际的 Surface）
 *   - 国产 ROM 另有私有字段，用反射试，试不到就算了。
 *
 * 另外：很多手机默认把非游戏应用锁 60Hz，这属于系统策略，
 * 能做的只是"申请"，最终由系统决定给不给。
 */
final class RefreshRateHelper {
    private static final String TAG = "WhaleRefresh";

    private RefreshRateHelper() {}

    /**
     * 申请以屏幕能给的最高刷新率渲染。
     * @return 申请的帧率；完全拿不到返回 0
     */
    static float requestHighest(Activity activity) {
        if (activity == null) return 0f;

        Display display = currentDisplay(activity);
        float target = highestRefreshRate(display);
        Log.i(TAG, "屏幕最高刷新率: " + target + "Hz");

        boolean done = false;

        // ---- ① 公开字段 preferredRefreshRate ----
        try {
            WindowManager.LayoutParams lp = activity.getWindow().getAttributes();
            lp.preferredRefreshRate = target;
            activity.getWindow().setAttributes(lp);
            done = true;
            Log.i(TAG, "preferredRefreshRate 已设为 " + target);
        } catch (Throwable t) {
            Log.w(TAG, "preferredRefreshRate 失败: " + t.getMessage());
        }

        // ---- ② Surface.setFrameRate（Android 11+）----
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            try {
                Surface surface = findSurface(activity.getWindow().getDecorView());
                if (surface != null) {
                    surface.setFrameRate(target, Surface.FRAME_RATE_COMPATIBILITY_DEFAULT);
                    done = true;
                    Log.i(TAG, "Surface.setFrameRate 已设为 " + target);
                }
            } catch (Throwable t) {
                Log.w(TAG, "Surface.setFrameRate 失败: " + t.getMessage());
            }
        }

        // ---- ③ 国产 ROM 私有字段 ----
        applyOemHints(activity, target);

        // ---- ④ 打开系统的高刷相关开关（部分 ROM 有）----
        enableBoostOnTouch(activity);

        return done ? target : 0f;
    }

    /** 触摸时临时提帧，很多 ROM 支持，能改善滑动跟手感（API 33+） */
    private static void enableBoostOnTouch(Activity activity) {
        // 这个 API 是 API 33 才加的，低版本直接跳过，避免抛异常
        if (Build.VERSION.SDK_INT < 33) return;
        try {
            activity.getWindow().setFrameRateBoostOnTouchEnabled(true);
            Log.i(TAG, "已开启触摸提帧");
        } catch (Throwable t) {
            Log.d(TAG, "触摸提帧不可用: " + t.getMessage());
        }
    }

    /** 从 View 树里找出真正承载画面的 Surface */
    private static Surface findSurface(View root) {
        if (root == null) return null;
        if (root instanceof SurfaceView) {
            return ((SurfaceView) root).getHolder().getSurface();
        }
        if (root instanceof TextureView) {
            return new Surface(((TextureView) root).getSurfaceTexture());
        }
        if (root instanceof ViewGroup) {
            ViewGroup g = (ViewGroup) root;
            for (int i = 0; i < g.getChildCount(); i++) {
                Surface s = findSurface(g.getChildAt(i));
                if (s != null) return s;
            }
        }
        return null;
    }

    /** 屏幕支持的最高刷新率 */
    static float highestRefreshRate(Display display) {
        if (display == null) return 60f;
        try {
            Display.Mode[] modes = display.getSupportedModes();
            if (modes == null || modes.length == 0) return display.getRefreshRate();
            float best = 60f;
            for (Display.Mode m : modes) {
                if (m.getRefreshRate() > best) best = m.getRefreshRate();
            }
            return Math.round(best);
        } catch (Throwable t) {
            return 60f;
        }
    }

    /** 当前 Activity 所在的 Display */
    static Display currentDisplay(Activity activity) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                return activity.getDisplay();
            }
            DisplayManager dm = (DisplayManager) activity.getSystemService(Activity.DISPLAY_SERVICE);
            if (dm != null) return dm.getDisplay(Display.DEFAULT_DISPLAY);
        } catch (Throwable t) {
            Log.w(TAG, "取 Display 失败: " + t.getMessage());
        }
        return null;
    }

    /**
     * 国产 ROM 常读这些私有字段，名字各不相同，逐个试。
     * 字段不存在是正常情况，不影响功能。
     */
    private static void applyOemHints(Activity activity, float target) {
        String[] fields = {
                "miuiRefreshRate",      // 小米 MIUI
                "maxRefreshRate",       // 部分 OPPO / realme
                "vivoMaxRefreshRate",   // vivo
        };
        for (String name : fields) {
            try {
                WindowManager.LayoutParams lp = activity.getWindow().getAttributes();
                java.lang.reflect.Field f = lp.getClass().getField(name);
                if (f.getType() == float.class) {
                    f.setFloat(lp, target);
                    activity.getWindow().setAttributes(lp);
                    Log.i(TAG, "已写入厂商字段 " + name + " = " + target);
                }
            } catch (Throwable ignored) {
                // 正常，继续
            }
        }
    }

    /** 当前实际生效的刷新率 */
    static float currentRefreshRate(Activity activity) {
        Display d = currentDisplay(activity);
        if (d == null) return 0f;
        try {
            return d.getRefreshRate();
        } catch (Throwable t) {
            return 0f;
        }
    }
}
