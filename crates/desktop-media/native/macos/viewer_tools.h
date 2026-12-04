#pragma once

@interface PABViewerTools : NSView {
@public
    ViewerToolsDrag drag;
    pab_mac::ViewInput* input;
}
- (void)placeInViewer;
@end

@implementation PABViewerTools
- (void)placeInViewer {
    const auto area = self.superview.bounds;
    const double size = pab_viewer_tools_size, edge = size / 2 + pab_viewer_tools_padding;
    const double x = ViewerToolsDrag::center(drag.position.x, area.size.width, edge);
    const double y = ViewerToolsDrag::center(drag.position.y, area.size.height, edge);
    self.frame = NSMakeRect(area.origin.x + x - size / 2,
        area.origin.y + (self.superview.flipped ? y : area.size.height - y) - size / 2, size, size);
}
- (NSView*)hitTest:(NSPoint)point {
    const auto local = [self convertPoint:point fromView:self.superview];
    return std::hypot(local.x - NSMidX(self.bounds), local.y - NSMidY(self.bounds)) <= NSWidth(self.bounds) / 2
        ? [super hitTest:point] : nil;
}
- (BOOL)acceptsFirstMouse:(NSEvent*)event { return YES; }
- (void)resetCursorRects { [self addCursorRect:self.bounds cursor:NSCursor.pointingHandCursor]; }
- (void)drawRect:(NSRect)dirty {
    const BOOL active = input && input->enabled;
    [[NSColor colorWithSRGBRed:(active ? 21 : 36)/255.0 green:(active ? 67 : 54)/255.0 blue:(active ? 61 : 65)/255.0 alpha:1] setFill];
    auto shape = [NSBezierPath bezierPathWithOvalInRect:NSInsetRect(self.bounds,0.5,0.5)];
    [shape fill];
    [[NSColor colorWithSRGBRed:0.31 green:0.48 blue:0.49 alpha:1] setStroke];
    [shape stroke];
    [[NSColor colorWithSRGBRed:0.87 green:0.94 blue:0.95 alpha:1] setFill];
    for (double offset : {-6.0, 0.0, 6.0})
        [[NSBezierPath bezierPathWithOvalInRect:NSMakeRect(NSMidX(self.bounds)+offset-1.6,NSMidY(self.bounds)-1.6,3.2,3.2)] fill];
}
- (NSPoint)pointInViewer:(NSEvent*)event {
    const auto view = self.superview;
    const auto area = view.bounds;
    const auto point = [view convertPoint:event.locationInWindow fromView:nil];
    return NSMakePoint(point.x - area.origin.x, view.flipped ? point.y - area.origin.y : NSMaxY(area) - point.y);
}
- (void)mouseDown:(NSEvent*)event {
    const auto p = [self pointInViewer:event];
    const auto size = self.superview.bounds.size;
    input->release();
    drag.begin(p.x,p.y,size.width,size.height,pab_viewer_tools_size/2+pab_viewer_tools_padding);
}
- (void)mouseDragged:(NSEvent*)event {
    const auto p = [self pointInViewer:event];
    const auto size = self.superview.bounds.size;
    if (drag.move(p.x,p.y,size.width,size.height,pab_viewer_tools_size/2+pab_viewer_tools_padding,5)) [self placeInViewer];
}
- (void)mouseUp:(NSEvent*)event {
    if (!drag.active) return;
    [self mouseDragged:event];
    if (drag.finish()) input->emit(10,drag.position.x,drag.position.y,0,true);
    else input->emit(10);
}
- (BOOL)accessibilityPerformPress {
    if (!input) return NO;
    input->release(); input->emit(10); return YES;
}
@end
