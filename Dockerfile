# syntax=docker/dockerfile:1
ARG GO_IMAGE=public.ecr.aws/docker/library/golang:1.26.10-alpine
FROM --platform=$BUILDPLATFORM ${GO_IMAGE} AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY cmd ./cmd
COPY internal ./internal
COPY deploy/assets.go deploy/install.sh deploy/mfstatus-agent.* ./deploy/
ARG TARGETOS TARGETARCH
ARG VERSION=dev
RUN mkdir -p /out/data && CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go build -trimpath \
    -ldflags="-s -w -X main.version=$VERSION" -o /out/mfstatus ./cmd/mfstatus

FROM scratch
COPY --from=build /out/mfstatus /mfstatus
COPY --chown=10001:10001 --from=build /out/data /data
USER 10001:10001
VOLUME ["/data"]
EXPOSE 8080
ENTRYPOINT ["/mfstatus"]
CMD ["-listen", "0.0.0.0:8080", "-db", "/data/mfstatus.sqlite", "-password-file", "/run/secrets/mfstatus-admin"]
