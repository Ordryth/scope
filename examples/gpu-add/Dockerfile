FROM nvidia/cuda:12.2.2-devel-ubuntu22.04 AS build
COPY add.cu /src/add.cu
RUN nvcc -arch=sm_86 /src/add.cu -o /gpu-add

FROM nvidia/cuda:12.2.2-base-ubuntu22.04
COPY --from=build /gpu-add /usr/local/bin/gpu-add
RUN mkdir -p /output
ENTRYPOINT ["/usr/local/bin/gpu-add"]
