# syntax=docker/dockerfile:1
ARG RUST_IMAGE=public.ecr.aws/docker/library/rust:1.100.1-alpine3.24
FROM ${RUST_IMAGE} AS build
WORKDIR /src
RUN apk add --no-cache build-base
COPY Cargo.toml Cargo.lock ./
COPY src ./src
RUN cargo build --release --locked

FROM scratch
COPY --from=build /src/target/release/mfstatus-agent /mfstatus-agent
ENTRYPOINT ["/mfstatus-agent"]
