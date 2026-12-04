#pragma once
#include <algorithm>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <stdexcept>

// Keep in sync with the viewer's titlebar and tools ball in CSS.
constexpr int pab_viewer_titlebar_height = 42;
constexpr int pab_viewer_tools_size = 36;
constexpr int pab_viewer_tools_padding = 4;

struct ViewerToolsPosition {
    uint16_t x = 2621; // Four percent from the left edge.
    uint16_t y = 32768;
};

class ViewerToolsDrag {
    double start_x_ = 0, start_y_ = 0, offset_x_ = 0, offset_y_ = 0;
    ViewerToolsPosition previous_;
    bool moved_ = false;
public:
    ViewerToolsPosition position;
    bool active = false;

    static double center(uint16_t ratio, double extent, double edge) {
        edge = (std::min)(edge, extent / 2);
        return (std::clamp)(extent * ratio / 65535.0, edge, extent - edge);
    }
    static uint16_t ratio(double coordinate, double extent, double edge) {
        if (extent <= 0) return 32768;
        edge = (std::min)(edge, extent / 2);
        return static_cast<uint16_t>(std::lround((std::clamp)(coordinate, edge, extent - edge) * 65535 / extent));
    }
    void begin(double x, double y, double width, double height, double edge) {
        active = true; moved_ = false; start_x_ = x; start_y_ = y;
        previous_ = position;
        offset_x_ = x - center(position.x, width, edge);
        offset_y_ = y - center(position.y, height, edge);
    }
    bool move(double x, double y, double width, double height, double edge, double threshold) {
        if (!active || (!moved_ && std::hypot(x - start_x_, y - start_y_) < threshold)) return false;
        moved_ = true;
        position = {ratio(x - offset_x_, width, edge), ratio(y - offset_y_, height, edge)};
        return true;
    }
    bool finish() { active = false; return moved_; }
    void cancel() { if (active) position = previous_; active = false; }
};

inline ViewerToolsPosition viewer_tools_position(const uint8_t* bytes, size_t size) {
    if (size != 5) throw std::runtime_error("Invalid viewer tools position");
    return {uint16_t(bytes[1] | (bytes[2] << 8)), uint16_t(bytes[3] | (bytes[4] << 8))};
}
