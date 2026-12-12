# R8/ProGuard 规则
# WebView 的 @JavascriptInterface 方法靠反射调用，名字不能被混淆掉
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
# 应用自己的类和 BuildConfig（页面通过 NativeDevice 读 MODE / LOCK_SERVER 等）
-keep class com.whale.aitavern.** { *; }
# 不用反射序列化的库，避免误报；保留注解
-keepattributes *Annotation*
