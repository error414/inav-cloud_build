# Build environment for one INAV commit: toolchain, sources and a finished cmake configure.
# The image is built by the worker (once per commit). The target build itself then runs
# without network access and only invokes ninja.
#
# The base and packages match the Dockerfile in the INAV repository; cmake downloads
# the right version of the ARM toolchain by itself.

FROM ubuntu:jammy

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
	&& apt-get install -y --no-install-recommends \
		ca-certificates git cmake make ninja-build ruby gcc libc6-dev python3 python3-yaml \
	&& rm -rf /var/lib/apt/lists/*

RUN useradd --create-home --uid 10001 builder \
	&& mkdir /inav /out \
	&& chown builder:builder /inav /out

COPY --chmod=755 icb-build /usr/local/bin/icb-build
COPY cloud-build.cmake /usr/local/share/icb/cloud-build.cmake

USER builder
WORKDIR /inav

ARG INAV_REPO
ARG INAV_COMMIT
RUN git init -q . \
	&& git remote add origin "$INAV_REPO" \
	&& git fetch -q --depth 1 origin "$INAV_COMMIT" \
	&& git checkout -q FETCH_HEAD \
	&& test "$(git rev-parse HEAD)" = "$INAV_COMMIT"

# cloud-build.cmake adds -DCLOUD_BUILD and the job's build tags to every target.
# The tags come from this file; icb-build fills it in for each job.
RUN : > /home/builder/icb-defines.rsp

RUN cmake -GNinja -DCMAKE_BUILD_TYPE=Release \
		-DCMAKE_PROJECT_INCLUDE=/usr/local/share/icb/cloud-build.cmake \
		-B build -S .

LABEL icb.commit="$INAV_COMMIT"

ENTRYPOINT ["/usr/local/bin/icb-build"]
