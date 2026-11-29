cmake_minimum_required(VERSION 3.22.1)
project(ecoute_nodejni CXX)

# prepare.mjs 解出的 nodejs-mobile 目录：include/node 与 bin/<abi>/libnode.so
if(NOT DEFINED ECOUTE_NODE_ROOT)
    message(FATAL_ERROR "缺少 ECOUTE_NODE_ROOT，请先运行 node android/prepare.mjs")
endif()

set(ECOUTE_NODE_INCLUDE "${ECOUTE_NODE_ROOT}/include/node")
set(ECOUTE_NODE_LIBRARY "${ECOUTE_NODE_ROOT}/bin/${ANDROID_ABI}/libnode.so")

if(NOT EXISTS "${ECOUTE_NODE_INCLUDE}/node.h")
    message(FATAL_ERROR "缺少 Node 头文件 ${ECOUTE_NODE_INCLUDE}/node.h，请先运行 node android/prepare.mjs")
endif()
if(NOT EXISTS "${ECOUTE_NODE_LIBRARY}")
    message(FATAL_ERROR "缺少 ${ANDROID_ABI} 的 libnode.so：${ECOUTE_NODE_LIBRARY}")
endif()

add_library(libnode SHARED IMPORTED)
set_target_properties(libnode PROPERTIES IMPORTED_LOCATION "${ECOUTE_NODE_LIBRARY}")

add_library(nodejni SHARED node_jni.cpp)
set_target_properties(nodejni PROPERTIES CXX_STANDARD 20 CXX_STANDARD_REQUIRED ON)

target_include_directories(nodejni PRIVATE "${ECOUTE_NODE_INCLUDE}")
target_compile_options(nodejni PRIVATE -Wall -Wextra -Wno-unused-parameter -fvisibility=hidden)
# 16 KB 页对齐（Android 15 起 16 KB 页设备要求原生库 LOAD 段 0x4000 对齐）。
target_link_options(nodejni PRIVATE "-Wl,-z,max-page-size=16384")
target_link_libraries(nodejni libnode android log)
