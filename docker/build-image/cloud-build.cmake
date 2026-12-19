# Loaded by cmake right after INAV's project() call (CMAKE_PROJECT_INCLUDE, see Dockerfile).
#
# Every firmware built by this service is compiled with CLOUD_BUILD defined, plus one
# -D<TAG> (or -D<TAG>=<number>) for each build tag of the job and -DCLOUD_HASH=<8 hex digits>,
# the start of the hash of the build. The tags differ from job to job while cmake is
# configured only once per image, so they are not baked into the build files: the
# compiler reads them from a response file (@file) that icb-build writes before it
# starts ninja.
#
# Both are added as compile options, not compile definitions, on purpose: a target
# inherits the directory's options as its own COMPILE_OPTIONS property, and INAV's
# settings generator reads that property. With plain definitions the generator would
# not see them and would generate settings for features that are turned off.
add_compile_options(-DCLOUD_BUILD @/home/builder/icb-defines.rsp)

# A compiler warning fails the build: a combination of build tags that does not compile
# cleanly must not end up as a firmware somebody flashes. Added here and not through INAV's
# own WARNINGS_AS_ERRORS option, which not every INAV version has.
add_compile_options(-Werror)

# INAV links with LTO (INTERPROCEDURAL_OPTIMIZATION). The cmake in this image passes a bare
# -flto, with which GCC runs the link-time compile jobs one after another and warns about
# it ("using serial compilation of N LTRANS jobs"). -flto=auto runs them on all CPU cores;
# the produced firmware is the same.
foreach(lang C CXX)
	if(CMAKE_${lang}_COMPILE_OPTIONS_IPO)
		list(TRANSFORM CMAKE_${lang}_COMPILE_OPTIONS_IPO REPLACE "^-flto$" "-flto=auto")
	endif()
endforeach()
