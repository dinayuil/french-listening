# JNI 入口由 Java 静态方法绑定，混淆时保持类名与方法名。
-keep class app.ecoute.frenchlistening.NodeRuntime { *; }
-keepclasseswithmembernames class * { native <methods>; }
