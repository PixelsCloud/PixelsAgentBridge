#pragma once

struct WebToolsCutouts {
    RECT ball{}, panel{}, submenu{};
    bool equals(const WebToolsCutouts& other) const {
        return EqualRect(&ball,&other.ball) && EqualRect(&panel,&other.panel) && EqualRect(&submenu,&other.submenu);
    }
};

// Keep the viewer WebView visible and clickable through the video HWND.
inline void apply_tools_region(HWND window, HRGN outer, const WebToolsCutouts& cutouts, int panel_corner) {
    if (!outer) throw std::runtime_error("Cannot allocate viewer window region");
    const auto subtract = [outer](HRGN cutout) {
        const int combined = cutout ? CombineRgn(outer, outer, cutout, RGN_DIFF) : ERROR;
        if (cutout) DeleteObject(cutout);
        if (combined == ERROR) {
            DeleteObject(outer);
            throw std::runtime_error("Cannot reserve space for Web viewer tools");
        }
    };
    const auto& ball = cutouts.ball;
    if (!IsRectEmpty(&ball)) subtract(CreateEllipticRgn(ball.left,ball.top,ball.right,ball.bottom));
    for (const RECT& panel : {cutouts.panel,cutouts.submenu}) {
        if (!IsRectEmpty(&panel))
            subtract(CreateRoundRectRgn(panel.left,panel.top,panel.right,panel.bottom,panel_corner,panel_corner));
    }
    if (!SetWindowRgn(window, outer, TRUE)) {
        DeleteObject(outer);
        throw std::runtime_error("Cannot apply viewer window region");
    }
}

class WebToolsRegion {
    using Bounds = std::array<uint16_t,4>;
    std::array<Bounds,3> regions_{};
    WebToolsCutouts cutouts_;
    LONG width_ = 0, height_ = 0;
    int corner_ = 0;
    static bool present(const Bounds& bounds) { return bounds[0]<bounds[2] && bounds[1]<bounds[3]; }
public:
    bool panel_open() const { return present(regions_[1]); }
    void regions(const uint8_t* bytes, size_t size) {
        if (size!=1+sizeof(regions_)) throw std::runtime_error("Invalid Web tools bounds");
        size_t offset=1;
        for (auto& bounds : regions_) {
            for (auto& coordinate : bounds) {
                coordinate=uint16_t(bytes[offset] | (bytes[offset+1]<<8));
                offset+=2;
            }
            if (bounds!=Bounds{} && !present(bounds)) throw std::runtime_error("Empty Web tools bounds");
        }
    }
    WebToolsCutouts layout(HWND surface, HWND host, const RECT& area) {
        if (!host || area.right <= 0 || area.bottom <= 0) return {};
        RECT viewport{}; GetClientRect(host,&viewport);
        POINT web_origin{}; MapWindowPoints(host,surface,&web_origin,1);
        const auto rectangle = [&](const Bounds& bounds) {
            if (!present(bounds)) return RECT{};
            const auto pixel = [](uint16_t ratio, LONG extent) { return LONG(std::lround(double(ratio)*extent/65535.0)); };
            const LONG x=web_origin.x, y=web_origin.y;
            return RECT{x+pixel(bounds[0],viewport.right),y+pixel(bounds[1],viewport.bottom),
                x+pixel(bounds[2],viewport.right),y+pixel(bounds[3],viewport.bottom)};
        };
        const int corner = MulDiv(24,GetDpiForWindow(host),96);
        WebToolsCutouts cutouts{rectangle(regions_[0]),rectangle(regions_[1]),rectangle(regions_[2])};
        if (area.right != width_ || area.bottom != height_ || corner != corner_ || !cutouts_.equals(cutouts)) {
            apply_tools_region(surface,CreateRectRgn(0,0,area.right,area.bottom),cutouts,corner);
            width_ = area.right; height_ = area.bottom; corner_ = corner; cutouts_ = cutouts;
        }
        POINT origin{}; ClientToScreen(surface,&origin);
        if (!IsRectEmpty(&cutouts.ball)) OffsetRect(&cutouts.ball,origin.x,origin.y);
        if (!IsRectEmpty(&cutouts.panel)) OffsetRect(&cutouts.panel,origin.x,origin.y);
        if (!IsRectEmpty(&cutouts.submenu)) OffsetRect(&cutouts.submenu,origin.x,origin.y);
        return cutouts;
    }
};
