cmake_minimum_required(VERSION 3.20)
project(pixelweave VERSION 0.4.1 LANGUAGES CXX)
set(PW_VERSION_SUFFIX "-ave.1" CACHE STRING "AVE private package version suffix")
find_package(Threads REQUIRED)
find_package(PNG REQUIRED)
find_package(ZLIB REQUIRED)
find_package(LibXml2 REQUIRED)
find_package(PkgConfig REQUIRED)
pkg_check_modules(RSVG REQUIRED IMPORTED_TARGET librsvg-2.0>=2.46 cairo)
option(PW_DEFLATE "Use libdeflate for PNG and SVGZ" ON)
option(PW_PORTABLE_PUBLISH "Exercise the POSIX exclusive directory reservation fallback" OFF)
option(PW_SANITIZE "Enable AddressSanitizer and UndefinedBehaviorSanitizer" OFF)
find_path(PW_JSON_INCLUDE nlohmann/json.hpp
  HINTS "${CMAKE_SOURCE_DIR}/vendor/nlohmann_json/include"
        "${CMAKE_SOURCE_DIR}/build/vendor/nlohmann_json/include" REQUIRED)

add_library(weave
    src/repair/constraints.cpp src/repair/search.cpp src/repair/pyramid.cpp src/repair/seams.cpp src/repair/structure.cpp
    src/repair/lighting.cpp src/repair/spatial.cpp src/repair/poisson_amg.cpp src/repair/blend.cpp
    src/workspace/store.cpp src/workspace/delta.cpp
    src/workspace/workflow.cpp src/workspace/package.cpp src/workspace/archive.cpp
    src/workspace/portable.cpp src/workspace/pair.cpp
    src/delivery/audit.cpp src/delivery/encode.cpp src/delivery/span_index.cpp
    src/direct/canonical_json.cpp src/direct/svg_safety.cpp
    src/direct/camera_match.cpp src/direct/vector_paint.cpp src/direct/pixel_patch.cpp src/direct/observe_geom.cpp src/direct/diffusion_curves.cpp src/direct/sculpt.cpp src/direct/mesh_warp.cpp
    src/direct/synthesize.cpp src/direct/diag_v19.cpp
    src/direct/direct_validate.cpp src/direct/direct_ledger.cpp
    src/direct/direct_observe.cpp src/direct/direct_solver.cpp src/direct/direct_delivery.cpp
    src/direct/dispatcher.cpp
    src/studio/raster.cpp src/studio/array.cpp src/studio/compose.cpp src/studio/warp.cpp src/studio/locate.cpp
    src/studio/matting.cpp src/studio/cache.cpp src/studio/runtime.cpp
    src/studio/trimap.cpp src/studio/quality.cpp src/studio/diagnostics.cpp
    src/studio/diag_copy.cpp src/studio/diag_structure.cpp src/studio/diag_light.cpp
    src/studio/diag_detail.cpp src/studio/diag_render.cpp
    src/publish.cpp src/svg.cpp src/image.cpp src/layers.cpp src/exact.cpp src/gradient.cpp src/trace.cpp src/outline.cpp src/pipeline.cpp)

target_compile_features(weave PUBLIC cxx_std_20)
target_include_directories(weave PUBLIC src)
target_include_directories(weave SYSTEM PUBLIC ${PW_JSON_INCLUDE})
target_link_libraries(weave PUBLIC Threads::Threads PNG::PNG ZLIB::ZLIB PkgConfig::RSVG LibXml2::LibXml2)

find_package(OpenSSL 1.1 QUIET COMPONENTS Crypto)
if(TARGET OpenSSL::Crypto)
  target_link_libraries(weave PRIVATE OpenSSL::Crypto)
  set_property(SOURCE src/workspace/delta.cpp APPEND PROPERTY COMPILE_DEFINITIONS PW_EVP)
endif()
find_package(JPEG QUIET)
if(TARGET JPEG::JPEG)
  target_link_libraries(weave PRIVATE JPEG::JPEG)
  target_compile_definitions(weave PRIVATE PW_JPEG)
elseif(UNIX)
  target_link_libraries(weave PRIVATE ${CMAKE_DL_LIBS})
  target_compile_definitions(weave PRIVATE PW_TURBOJPEG_DLOPEN)
endif()
if(PW_PORTABLE_PUBLISH)
  target_compile_definitions(weave PRIVATE PW_PORTABLE_PUBLISH)
endif()
if(PW_DEFLATE)
  find_library(DEFLATE_LIBRARY NAMES deflate libdeflate.so.0)
  if(DEFLATE_LIBRARY)
    target_link_libraries(weave PRIVATE ${DEFLATE_LIBRARY})
    target_compile_definitions(weave PRIVATE PW_DEFLATE)
  endif()
endif()
if(PW_SANITIZE)
  target_compile_options(weave PUBLIC -fsanitize=address,undefined -fno-omit-frame-pointer)
  target_link_options(weave PUBLIC -fsanitize=address,undefined)
endif()

set(PW_DIRECT2_MANIFEST "${CMAKE_CURRENT_SOURCE_DIR}/schema/manifest-direct-edit-0.2.json")
file(READ "${PW_DIRECT2_MANIFEST}" PW_DIRECT2_REGISTRY)
file(SHA256 "${PW_DIRECT2_MANIFEST}" PW_DIRECT_HASH)
set(PW_CONTRACT_FILES "${PW_DIRECT2_MANIFEST}")
foreach(kind request report rpc)
  set(name "direct-edit-${kind}-0.2.json")
  set(doc "${CMAKE_CURRENT_SOURCE_DIR}/schema/${name}")
  file(SHA256 "${doc}" actual)
  string(JSON expected GET "${PW_DIRECT2_REGISTRY}" schemas "${name}" sha256)
  if(NOT actual STREQUAL expected)
    message(FATAL_ERROR "pixelweave/direct-edit/0.2 schema digest mismatch in ${name}")
  endif()
  list(APPEND PW_CONTRACT_FILES "${doc}")
endforeach()

set(PW_DIRECT4_MANIFEST "${CMAKE_CURRENT_SOURCE_DIR}/schema/manifest-direct-edit-0.4.json")
file(READ "${PW_DIRECT4_MANIFEST}" PW_DIRECT4_REGISTRY)
file(SHA256 "${PW_DIRECT4_MANIFEST}" PW_DIRECT4_HASH)
list(APPEND PW_CONTRACT_FILES "${PW_DIRECT4_MANIFEST}")
foreach(kind request report rpc)
  set(name "direct-edit-${kind}-0.4.json")
  set(doc "${CMAKE_CURRENT_SOURCE_DIR}/schema/${name}")
  file(SHA256 "${doc}" actual)
  string(JSON expected GET "${PW_DIRECT4_REGISTRY}" schemas "${name}" sha256)
  if(NOT actual STREQUAL expected)
    message(FATAL_ERROR "pixelweave/direct-edit/0.4 schema digest mismatch in ${name}")
  endif()
  list(APPEND PW_CONTRACT_FILES "${doc}")
endforeach()

set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS ${PW_CONTRACT_FILES})
set_source_files_properties(src/direct/dispatcher.cpp PROPERTIES
  COMPILE_DEFINITIONS "PW_DIRECT_CONTRACT=\"${PW_DIRECT_HASH}\";PW_DIRECT4_CONTRACT=\"${PW_DIRECT4_HASH}\"")

add_executable(pixelweave src/main.cpp)
target_link_libraries(pixelweave PRIVATE weave)
if(MINGW)
  target_link_options(pixelweave PRIVATE -municode)
endif()
target_compile_definitions(weave PUBLIC PW_VERSION="${PROJECT_VERSION}${PW_VERSION_SUFFIX}")
foreach(target weave pixelweave)
  if(MSVC)
    target_compile_options(${target} PRIVATE /W4 /utf-8)
  else()
    target_compile_options(${target} PRIVATE -Wall -Wextra -Wpedantic -Wshadow)
  endif()
endforeach()

include(packaging.cmake)
include(CTest)
if(BUILD_TESTING)
  add_executable(foreground_bench EXCLUDE_FROM_ALL tools/foreground_bench.cpp)
  target_link_libraries(foreground_bench PRIVATE weave)
  add_executable(commit_bench EXCLUDE_FROM_ALL tools/commit_bench.cpp)
  target_include_directories(commit_bench SYSTEM PRIVATE ${PW_JSON_INCLUDE})
  target_link_libraries(commit_bench PRIVATE weave)

  add_executable(unit tests/unit.cpp)
  target_include_directories(unit SYSTEM PRIVATE ${PW_JSON_INCLUDE})
  target_link_libraries(unit PRIVATE weave)
  add_test(NAME unit COMMAND unit)

  add_executable(publish_test tests/publish.cpp)
  target_link_libraries(publish_test PRIVATE weave)
  add_test(NAME publish COMMAND publish_test)
  if(UNIX AND NOT PW_PORTABLE_PUBLISH)
    add_executable(portable_publish tests/publish.cpp src/publish.cpp)
    target_include_directories(portable_publish PRIVATE src)
    target_compile_features(portable_publish PRIVATE cxx_std_20)
    target_compile_definitions(portable_publish PRIVATE PW_PORTABLE_PUBLISH)
    target_link_libraries(portable_publish PRIVATE Threads::Threads)
    add_test(NAME portable_publish COMMAND portable_publish)
    set_tests_properties(portable_publish PROPERTIES TIMEOUT 30)
  endif()

  find_package(Python3 COMPONENTS Interpreter REQUIRED)
  add_test(NAME cli COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/tests/cli.py $<TARGET_FILE:pixelweave>)
  add_executable(history_test tests/history.cpp)
  target_include_directories(history_test SYSTEM PRIVATE ${PW_JSON_INCLUDE})
  target_link_libraries(history_test PRIVATE weave)
  add_test(NAME history COMMAND history_test)

  add_test(NAME registry20 COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/tools/schema20.py --check)
  add_test(NAME registry40 COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/tools/schema40.py --check)

  add_executable(span_index_test tests/span_index.cpp)
  target_include_directories(span_index_test SYSTEM PRIVATE ${PW_JSON_INCLUDE})
  target_link_libraries(span_index_test PRIVATE weave)
  add_test(NAME span_index COMMAND span_index_test)

  add_executable(direct_span_test tests/direct_span.cpp)
  target_include_directories(direct_span_test SYSTEM PRIVATE ${PW_JSON_INCLUDE})
  target_link_libraries(direct_span_test PRIVATE weave)
  add_test(NAME direct_span COMMAND direct_span_test)


  add_executable(camera_match_test tests/camera_match.cpp)
  target_include_directories(camera_match_test SYSTEM PRIVATE ${PW_JSON_INCLUDE})
  target_link_libraries(camera_match_test PRIVATE weave)
  add_test(NAME camera_match COMMAND camera_match_test)

  add_executable(vector_paint_test tests/vector_paint.cpp)
  target_include_directories(vector_paint_test SYSTEM PRIVATE ${PW_JSON_INCLUDE})
  target_link_libraries(vector_paint_test PRIVATE weave)
  add_test(NAME vector_paint COMMAND vector_paint_test)

  add_executable(mesh_warp_test tests/mesh_warp.cpp)
  target_include_directories(mesh_warp_test SYSTEM PRIVATE ${PW_JSON_INCLUDE})
  target_link_libraries(mesh_warp_test PRIVATE weave)
  add_test(NAME mesh_warp COMMAND mesh_warp_test)
  add_executable(pixel_patch_test tests/pixel_patch.cpp)
  target_include_directories(pixel_patch_test SYSTEM PRIVATE ${PW_JSON_INCLUDE})
  target_link_libraries(pixel_patch_test PRIVATE weave)
  add_test(NAME pixel_patch COMMAND pixel_patch_test)
  add_executable(observe_geom_test tests/observe_geom.cpp)
  target_include_directories(observe_geom_test SYSTEM PRIVATE ${PW_JSON_INCLUDE})
  target_link_libraries(observe_geom_test PRIVATE weave)
  add_test(NAME observe_geom COMMAND observe_geom_test)
  add_executable(creative_primitives_test tests/creative_primitives.cpp)
  target_include_directories(creative_primitives_test SYSTEM PRIVATE ${PW_JSON_INCLUDE})
  target_link_libraries(creative_primitives_test PRIVATE weave)
  add_test(NAME creative_primitives COMMAND creative_primitives_test)

  add_test(NAME direct_edit COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/tests/direct_edit.py $<TARGET_FILE:pixelweave>)
  add_test(NAME direct_acceptance COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/tests/direct_acceptance.py $<TARGET_FILE:pixelweave>)
  add_test(NAME direct_v2_contract COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/tests/direct_v2_contract.py $<TARGET_FILE:pixelweave>)
  add_test(NAME bundle_delivery COMMAND ${Python3_EXECUTABLE} ${CMAKE_SOURCE_DIR}/tests/bundle_delivery.py $<TARGET_FILE:pixelweave>)
  add_test(NAME unified_v04 COMMAND ${Python3_EXECUTABLE} ${CMAKE_SOURCE_DIR}/tests/unified_v04.py $<TARGET_FILE:pixelweave>)
  add_test(NAME adversarial_v041 COMMAND ${Python3_EXECUTABLE} ${CMAKE_SOURCE_DIR}/tests/adversarial_v041.py $<TARGET_FILE:pixelweave>)
  add_test(NAME visual_v19 COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/tests/visual_v19.py $<TARGET_FILE:pixelweave>)

  set_tests_properties(registry20 registry40 span_index direct_span camera_match vector_paint mesh_warp direct_edit direct_acceptance direct_v2_contract bundle_delivery unified_v04 adversarial_v041 visual_v19 unit publish cli history PROPERTIES TIMEOUT 120)
  if(PW_SANITIZE)
    set_tests_properties(span_index PROPERTIES TIMEOUT 600)
  endif()
endif()
