# Keep the installed CLI, protocol registries and offline tools together.
set(helpers tools/proof.py tools/proof.html tools/selfcheck.py tools/progressive_browser_test.py)
set(tool_hashes "{}")
foreach(helper IN LISTS helpers)
  get_filename_component(name "${helper}" NAME)
  file(SHA256 "${CMAKE_CURRENT_SOURCE_DIR}/${helper}" digest)
  string(JSON tool_hashes SET "${tool_hashes}" "${name}" "\"${digest}\"")
  set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS "${CMAKE_CURRENT_SOURCE_DIR}/${helper}")
endforeach()
set(sha256_backend GLib)
if(TARGET OpenSSL::Crypto)
  set(sha256_backend "OpenSSL ${OPENSSL_VERSION}")
endif()
set(compression zlib)
if(PW_DEFLATE AND DEFLATE_LIBRARY)
  set(compression libdeflate)
endif()
set(jpeg_backend none)
if(TARGET JPEG::JPEG)
  set(jpeg_backend libjpeg)
elseif(UNIX)
  set(jpeg_backend libturbojpeg-dlopen)
endif()
set(build_info "${CMAKE_CURRENT_BINARY_DIR}/build-info.json")
file(CONFIGURE OUTPUT "${build_info}" CONTENT [=[
{
  "version": "@PROJECT_VERSION@@PW_VERSION_SUFFIX@",
  "compiler": "@CMAKE_CXX_COMPILER_ID@ @CMAKE_CXX_COMPILER_VERSION@",
  "dependencies": {
    "libpng": "@PNG_VERSION_STRING@", "zlib": "@ZLIB_VERSION_STRING@",
    "libxml2": "@LIBXML2_VERSION_STRING@", "librsvg": "@RSVG_librsvg-2.0_VERSION@",
    "cairo": "@RSVG_cairo_VERSION@", "compression": "@compression@",
    "jpeg": "@jpeg_backend@", "sha256": "@sha256_backend@"
  },
  "tools": @tool_hashes@
}
]=] @ONLY)

install(TARGETS pixelweave RUNTIME DESTINATION bin)
install(FILES ${PW_CONTRACT_FILES} "${build_info}" ${helpers}
        DESTINATION share/pixelweave)
install(FILES README.md LICENSE UPSTREAM.md source.json DESTINATION share/pixelweave)
install(FILES vendor/nlohmann_json/LICENSE.MIT
        DESTINATION share/pixelweave/licenses RENAME nlohmann_json-LICENSE.MIT)
install(FILES docs/skill/SKILL.md DESTINATION share/pixelweave/skill)
install(FILES docs/skill/mcp.json DESTINATION share/pixelweave/skill)
install(DIRECTORY docs DESTINATION share/pixelweave FILES_MATCHING PATTERN "*.md")
install(FILES tools/pixelweave.bash DESTINATION share/bash-completion/completions RENAME pixelweave)
set(CPACK_PACKAGE_VERSION "${PROJECT_VERSION}${PW_VERSION_SUFFIX}")
set(CPACK_PACKAGE_FILE_NAME "pixelweave-${CPACK_PACKAGE_VERSION}-${CMAKE_SYSTEM_NAME}-${CMAKE_SYSTEM_PROCESSOR}")
set(CPACK_RESOURCE_FILE_LICENSE "${CMAKE_CURRENT_SOURCE_DIR}/LICENSE")
set(CPACK_GENERATOR TGZ)
set(CPACK_PACKAGE_CHECKSUM SHA256)
set(CPACK_SOURCE_IGNORE_FILES "/[.]git/;/build[^/]*/;/out/;/[.]ruff_cache/;/__pycache__/;[.]tmp[.]")
include(CPack)
