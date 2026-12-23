# Audit image for AI security scanners (contract of Anthropic's OSS Scanner, usable by any offline audit).
#
# Built from the repository root with network access; the audit then runs in it WITHOUT network. Everything the
# tests need is therefore fetched here. This is not the production image (see /Dockerfile).
#
#   docker build -f .oss-scanner/Dockerfile -t navirack-audit .
#   docker run --rm -it --network none navirack-audit bash
#
# No Docker daemon, PostgreSQL or real server inside: the panel's tests use an embedded PostgreSQL (PGlite) and a
# simulated engine and agent; the agent's tests use a scripted Docker and the real restic and git.

FROM golang:1.25-trixie AS go

FROM node:24-trixie
COPY --from=go /usr/local/go /usr/local/go
# GOTOOLCHAIN=local and GOPROXY=off: the agent only uses the standard library, nothing may be downloaded later.
ENV PATH=/usr/local/go/bin:$PATH GOTOOLCHAIN=local GOPROXY=off GOFLAGS=-buildvcs=false
RUN apt-get update \
 && apt-get install -y --no-install-recommends restic zstd openssh-client \
 && rm -rf /var/lib/apt/lists/*

# Scanner contract: the checkout lives at /src.
COPY . /src
WORKDIR /src
RUN git config --system --add safe.directory /src

RUN npm ci
RUN npm run build
# The agent, and its compiled tests kept in Go's build cache.
RUN cd agent && go build -o /usr/local/bin/navirack-agent . && go vet ./...

# A failing test must not abort the build: the output says so, and the audit can still read the code.
RUN npx -w apps/api vitest run src/isolation-matrix.test.ts src/panel-ssrf.test.ts \
 || echo "WARNING: panel tests reported failures"
RUN cd agent && go test ./... || echo "WARNING: agent tests reported failures"
