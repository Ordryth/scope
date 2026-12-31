#include <cuda_runtime.h>
#include <cstdio>
#include <cstdlib>
#include <fstream>

void check(cudaError_t status) {
    if (status != cudaSuccess) {
        std::fprintf(stderr, "CUDA error: %s\n", cudaGetErrorString(status));
        std::exit(1);
    }
}

__global__ void add(int left, int right, int* result) {
    *result = left + right;
}

int main() {
    int* device_result = nullptr;
    int result = 0;
    check(cudaMalloc(&device_result, sizeof(int)));
    add<<<1, 1>>>(20, 22, device_result);
    check(cudaGetLastError());
    check(cudaMemcpy(&result, device_result, sizeof(int), cudaMemcpyDeviceToHost));
    check(cudaFree(device_result));
    if (result != 42) return 1;

    std::ofstream output("/output/result.json");
    output << "{\"result\":" << result << "}\n";
    output.close();
    if (!output) {
        std::fprintf(stderr, "Could not save /output/result.json\n");
        return 1;
    }
    std::printf("GPU calculated 20 + 22 = %d\n", result);
}
