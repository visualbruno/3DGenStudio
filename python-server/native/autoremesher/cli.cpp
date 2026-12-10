// Headless driver for the AutoRemesher core (https://github.com/huxingyi/autoremesher, MIT).
//
// The upstream executable is a Qt GUI whose headless mode still needs Qt and an
// OpenGL context; the core library under src/AutoRemesher needs neither. This
// is the whole front end the Python mesh service needs: a triangle mesh in, a
// quad-dominant polygon mesh out, progress on stdout.
//
//   autoremesher_cli --input in.(arm|obj) --output out.(arq|obj) --target-quads N
//                    [--scaling S] [--adaptivity A] [--anisotropy A]
//                    [--sharp-edge DEG] [--smooth-normal DEG] [--verbose]
//   autoremesher_cli --version
//
// Binary formats (little-endian; .obj is accepted on either side for testing):
//   input  "ARM1" u32 vertexCount u32 triangleCount f64[v*3] u32[t*3]
//   output "ARQ1" u32 vertexCount u32 polygonCount u32 indexCount
//                 f64[v*3] u32[polygonCount] (sides) u32[indexCount]
//
// stdout protocol, one record per line (the core also prints a few untagged
// lines of its own; readers must ignore anything without one of these tags):
//   PROGRESS <permille> <status>
//   RESULT vertices=<n> polygons=<n> seconds=<s>
//   ERROR <message>
// The core logs heavily to std::cerr; that is discarded unless --verbose.
#include <AutoRemesher/AutoRemesher>

#include <cctype>
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <iostream>
#include <sstream>
#include <streambuf>
#include <string>
#include <vector>

#ifndef AR_UPSTREAM_REVISION
#define AR_UPSTREAM_REVISION "unknown"
#endif

namespace {

const char* kCliVersion = "1";

class NullBuffer : public std::streambuf {
protected:
    int overflow(int c) override { return c; }
};

bool endsWith(const std::string& text, const char* suffix)
{
    const size_t n = std::strlen(suffix);
    if (text.size() < n)
        return false;
    for (size_t i = 0; i < n; ++i) {
        if (std::tolower((unsigned char)text[text.size() - n + i]) != suffix[i])
            return false;
    }
    return true;
}

void fail(const std::string& message)
{
    std::fprintf(stdout, "ERROR %s\n", message.c_str());
    std::fflush(stdout);
}

bool readObj(const std::string& path, std::vector<AutoRemesher::Vector3>& vertices,
    std::vector<std::vector<size_t>>& triangles)
{
    std::ifstream in(path);
    if (!in)
        return false;
    std::string line;
    while (std::getline(in, line)) {
        if (line.size() < 2)
            continue;
        std::istringstream stream(line);
        std::string tag;
        stream >> tag;
        if (tag == "v") {
            double x = 0, y = 0, z = 0;
            stream >> x >> y >> z;
            vertices.emplace_back(x, y, z);
        } else if (tag == "f") {
            std::vector<size_t> polygon;
            std::string token;
            while (stream >> token)
                polygon.push_back(std::stoul(token.substr(0, token.find('/'))) - 1);
            for (size_t i = 1; i + 1 < polygon.size(); ++i)
                triangles.push_back({ polygon[0], polygon[i], polygon[i + 1] });
        }
    }
    return true;
}

bool readBinary(const std::string& path, std::vector<AutoRemesher::Vector3>& vertices,
    std::vector<std::vector<size_t>>& triangles)
{
    std::ifstream in(path, std::ios::binary);
    if (!in)
        return false;
    char magic[4];
    uint32_t vertexCount = 0, triangleCount = 0;
    in.read(magic, 4);
    in.read(reinterpret_cast<char*>(&vertexCount), 4);
    in.read(reinterpret_cast<char*>(&triangleCount), 4);
    if (!in || std::memcmp(magic, "ARM1", 4) != 0)
        return false;
    std::vector<double> positions(size_t(vertexCount) * 3);
    std::vector<uint32_t> indices(size_t(triangleCount) * 3);
    in.read(reinterpret_cast<char*>(positions.data()), positions.size() * sizeof(double));
    in.read(reinterpret_cast<char*>(indices.data()), indices.size() * sizeof(uint32_t));
    if (!in)
        return false;
    vertices.reserve(vertexCount);
    for (size_t i = 0; i < vertexCount; ++i)
        vertices.emplace_back(positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2]);
    triangles.reserve(triangleCount);
    for (size_t i = 0; i < triangleCount; ++i)
        triangles.push_back({ indices[i * 3], indices[i * 3 + 1], indices[i * 3 + 2] });
    return true;
}

bool writeObj(const std::string& path, const std::vector<AutoRemesher::Vector3>& vertices,
    const std::vector<std::vector<size_t>>& polygons)
{
    std::ofstream out(path);
    if (!out)
        return false;
    out.precision(9);
    for (const auto& v : vertices)
        out << "v " << v.x() << " " << v.y() << " " << v.z() << "\n";
    for (const auto& polygon : polygons) {
        out << "f";
        for (size_t index : polygon)
            out << " " << (index + 1);
        out << "\n";
    }
    return bool(out);
}

bool writeBinary(const std::string& path, const std::vector<AutoRemesher::Vector3>& vertices,
    const std::vector<std::vector<size_t>>& polygons)
{
    std::ofstream out(path, std::ios::binary);
    if (!out)
        return false;
    std::vector<double> positions;
    positions.reserve(vertices.size() * 3);
    for (const auto& v : vertices) {
        positions.push_back(v.x());
        positions.push_back(v.y());
        positions.push_back(v.z());
    }
    std::vector<uint32_t> sides;
    std::vector<uint32_t> indices;
    sides.reserve(polygons.size());
    for (const auto& polygon : polygons) {
        sides.push_back(uint32_t(polygon.size()));
        for (size_t index : polygon)
            indices.push_back(uint32_t(index));
    }
    const uint32_t header[3] = { uint32_t(vertices.size()), uint32_t(polygons.size()), uint32_t(indices.size()) };
    out.write("ARQ1", 4);
    out.write(reinterpret_cast<const char*>(header), sizeof(header));
    out.write(reinterpret_cast<const char*>(positions.data()), positions.size() * sizeof(double));
    out.write(reinterpret_cast<const char*>(sides.data()), sides.size() * sizeof(uint32_t));
    out.write(reinterpret_cast<const char*>(indices.data()), indices.size() * sizeof(uint32_t));
    return bool(out);
}

void reportProgress(void*, float progress, const char* status)
{
    // Several steps are shorter than one permille; reprint on a new step name too.
    static int lastPermille = -1;
    static std::string lastStatus;
    const int permille = int(progress * 1000.0f);
    const std::string current = status ? status : "";
    if (permille == lastPermille && current == lastStatus)
        return;
    lastPermille = permille;
    lastStatus = current;
    std::fprintf(stdout, "PROGRESS %d %s\n", permille, current.c_str());
    std::fflush(stdout);
}

} // namespace

int main(int argc, char** argv)
{
    std::string input, output;
    size_t targetQuads = 0;
    double scaling = 0.0, adaptivity = 1.0, anisotropy = 1.0;
    double sharpEdge = AutoRemesher::AutoRemesher::m_defaultSharpEdgeDegrees, smoothNormal = 0.0;
    bool verbose = false;

    for (int i = 1; i < argc; ++i) {
        const std::string arg = argv[i];
        auto value = [&](const char* name) -> const char* {
            if (i + 1 >= argc) {
                fail(std::string("missing value for ") + name);
                std::exit(2);
            }
            return argv[++i];
        };
        if (arg == "--version") {
            std::fprintf(stdout, "autoremesher_cli %s upstream %s\n", kCliVersion, AR_UPSTREAM_REVISION);
            return 0;
        } else if (arg == "--input") {
            input = value("--input");
        } else if (arg == "--output") {
            output = value("--output");
        } else if (arg == "--target-quads") {
            targetQuads = std::strtoull(value("--target-quads"), nullptr, 10);
        } else if (arg == "--scaling") {
            scaling = std::atof(value("--scaling"));
        } else if (arg == "--adaptivity") {
            adaptivity = std::atof(value("--adaptivity"));
        } else if (arg == "--anisotropy") {
            anisotropy = std::atof(value("--anisotropy"));
        } else if (arg == "--sharp-edge") {
            sharpEdge = std::atof(value("--sharp-edge"));
        } else if (arg == "--smooth-normal") {
            smoothNormal = std::atof(value("--smooth-normal"));
        } else if (arg == "--verbose") {
            verbose = true;
        } else {
            fail("unknown argument " + arg);
            return 2;
        }
    }
    if (input.empty() || output.empty() || targetQuads == 0) {
        fail("usage: --input FILE --output FILE --target-quads N [options]");
        return 2;
    }

    NullBuffer nullBuffer;
    std::streambuf* originalCerr = nullptr;
    if (!verbose)
        originalCerr = std::cerr.rdbuf(&nullBuffer);

    std::vector<AutoRemesher::Vector3> vertices;
    std::vector<std::vector<size_t>> triangles;
    const bool loaded = endsWith(input, ".obj") ? readObj(input, vertices, triangles)
                                                : readBinary(input, vertices, triangles);
    if (!loaded) {
        fail("cannot read input mesh " + input);
        return 3;
    }
    for (const auto& triangle : triangles) {
        for (size_t index : triangle) {
            if (index >= vertices.size()) {
                fail("triangle index out of range");
                return 3;
            }
        }
    }

    AutoRemesher::AutoRemesher remesher(vertices, triangles);
    // The upstream GUI does the same: a quad is two triangles' worth of area.
    remesher.setTargetTriangleCount(targetQuads * 2);
    if (scaling > 0.0)
        remesher.setScaling(scaling);
    remesher.setGradientAdaptivity(adaptivity);
    remesher.setAnisotropy(anisotropy);
    remesher.setSharpEdgeDegrees(sharpEdge);
    remesher.setSmoothNormalDegrees(smoothNormal);
    remesher.setProgressHandler(reportProgress);

    const auto start = std::chrono::steady_clock::now();
    bool ok = false;
    try {
        ok = remesher.remesh();
    } catch (const std::exception& e) {
        fail(std::string("remesh threw: ") + e.what());
        return 4;
    }
    const double seconds = std::chrono::duration<double>(std::chrono::steady_clock::now() - start).count();
    if (!ok) {
        fail("remesh failed");
        return 4;
    }
    if (remesher.remeshedQuads().empty()) {
        fail("remesh produced no faces");
        return 4;
    }

    const bool written = endsWith(output, ".obj")
        ? writeObj(output, remesher.remeshedVertices(), remesher.remeshedQuads())
        : writeBinary(output, remesher.remeshedVertices(), remesher.remeshedQuads());
    if (!written) {
        fail("cannot write output mesh " + output);
        return 5;
    }
    if (originalCerr)
        std::cerr.rdbuf(originalCerr);
    std::fprintf(stdout, "RESULT vertices=%zu polygons=%zu seconds=%.3f\n",
        remesher.remeshedVertices().size(), remesher.remeshedQuads().size(), seconds);
    if (verbose) {
        for (const auto& line : remesher.phaseReport())
            std::fprintf(stdout, "  %s\n", line.c_str());
    }
    std::fflush(stdout);
    return 0;
}
