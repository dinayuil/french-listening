// 极薄的 JNI 层：只负责把 Kotlin/Java 侧的路径与密钥材料交给 node::Start。
// 事件循环、模块加载、HTTP 服务都在 JS 侧（mobile/host.mjs）。

#include <jni.h>
#include <node.h>

#include <sys/stat.h>
#include <unistd.h>

#include <atomic>
#include <cstdlib>
#include <string>
#include <vector>

namespace {

std::atomic<bool> g_started{false};

// node::Start 可能在运行期读取 argv 指向的内存，因此这些字符串必须活到进程结束。
std::vector<std::string> g_arguments;
std::vector<char*> g_argv;

std::string to_string(JNIEnv* env, jstring value) {
  if (value == nullptr) return {};
  const char* chars = env->GetStringUTFChars(value, nullptr);
  if (chars == nullptr) return {};
  std::string result(chars);
  env->ReleaseStringUTFChars(value, chars);
  return result;
}

void set_env(const char* name, const std::string& value) {
  if (!value.empty()) setenv(name, value.c_str(), 1);
}

}  // namespace

extern "C" JNIEXPORT jint JNICALL
Java_app_ecoute_frenchlistening_NodeRuntime_nativeStart(
    JNIEnv* env, jclass /*clazz*/, jstring entry_path, jstring data_directory,
    jstring token_hex, jstring key_hex) {
  if (g_started.exchange(true)) return -2;

  const std::string entry = to_string(env, entry_path);
  const std::string data_dir = to_string(env, data_directory);
  const std::string token = to_string(env, token_hex);
  const std::string key = to_string(env, key_hex);

  if (entry.empty() || data_dir.empty() || token.empty() || key.empty()) return -3;
  if (chdir(data_dir.c_str()) != 0) return -4;

  // Node 需要可写的临时目录；所有路径都在应用内部存储中。
  set_env("HOME", data_dir);
  set_env("TMPDIR", data_dir + "/tmp");
  set_env("TMP", data_dir + "/tmp");
  set_env("NODE_OPTIONS", "");
  set_env("UV_THREADPOOL_SIZE", "4");

  g_arguments = {
      "node",
      entry,
      data_dir,
      token,
      key,
  };
  g_argv.clear();
  g_argv.reserve(g_arguments.size() + 1);
  for (std::string& argument : g_arguments) {
    g_argv.push_back(const_cast<char*>(argument.c_str()));
  }
  g_argv.push_back(nullptr);

  return node::Start(static_cast<int>(g_arguments.size()), g_argv.data());
}
