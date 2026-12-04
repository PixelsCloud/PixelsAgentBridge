#pragma once

namespace pab_linux {
class GtkViewerTools {
    GtkWidget* ball_ = nullptr;
    GtkWidget* overlay_ = nullptr;
    GtkWidget* surface_ = nullptr;
    ViewInput* input_ = nullptr;
    ViewerToolsDrag drag_;
    double mouse_x_ = 0, mouse_y_ = 0, center_x_ = 0, center_y_ = 0;
    static constexpr int size = pab_viewer_tools_size;
    static constexpr double edge = size / 2.0 + pab_viewer_tools_padding;

    static gboolean allocate(GtkOverlay*, GtkWidget* widget, GdkRectangle* rect, gpointer data) {
        auto& self = *static_cast<GtkViewerTools*>(data);
        if (widget != self.ball_) return FALSE;
        const int top = gtk_widget_get_margin_top(self.surface_);
        const int width = gtk_widget_get_allocated_width(self.overlay_);
        const int height = gtk_widget_get_allocated_height(self.overlay_) - top;
        rect->x = int(std::lround(ViewerToolsDrag::center(self.drag_.position.x,width,edge) - size / 2.0));
        rect->y = top +
            int(std::lround(ViewerToolsDrag::center(self.drag_.position.y,height,edge) - size / 2.0));
        rect->width = size; rect->height = size;
        return TRUE;
    }
    void move(double x, double y) {
        if (drag_.move(center_x_ + x - mouse_x_,center_y_ + y - mouse_y_,
                gtk_widget_get_allocated_width(surface_),gtk_widget_get_allocated_height(surface_),edge,5))
            gtk_widget_queue_allocate(overlay_);
    }
    static gboolean button(GtkWidget* widget, GdkEventButton* event, gpointer data) {
        auto& self = *static_cast<GtkViewerTools*>(data);
        if (event->button != GDK_BUTTON_PRIMARY) return TRUE;
        if (event->type == GDK_BUTTON_PRESS) {
            const int width = gtk_widget_get_allocated_width(self.surface_);
            const int height = gtk_widget_get_allocated_height(self.surface_);
            self.mouse_x_ = event->x_root; self.mouse_y_ = event->y_root;
            self.center_x_ = ViewerToolsDrag::center(self.drag_.position.x,width,edge);
            self.center_y_ = ViewerToolsDrag::center(self.drag_.position.y,height,edge);
            self.input_->release();
            self.drag_.begin(self.center_x_,self.center_y_,width,height,edge);
            gtk_grab_add(widget);
        } else if (event->type == GDK_BUTTON_RELEASE && self.drag_.active) {
            self.move(event->x_root,event->y_root);
            if (self.drag_.finish()) self.input_->tools(true,self.drag_.position.x,self.drag_.position.y);
            else self.input_->tools(false);
            gtk_grab_remove(widget);
        }
        return TRUE;
    }

public:
    void initialize(GtkWidget* overlay, GtkWidget* surface, ViewInput& input) {
        overlay_ = overlay; surface_ = surface; input_ = &input;
        ball_ = gtk_button_new_with_label("•••");
        g_object_ref_sink(ball_);
        atk_object_set_name(gtk_widget_get_accessible(ball_), "Remote desktop tools");
        gtk_widget_set_focus_on_click(ball_,FALSE);
        gtk_widget_add_events(ball_,GDK_BUTTON_PRESS_MASK|GDK_BUTTON_RELEASE_MASK|GDK_POINTER_MOTION_MASK);
        auto* style = gtk_css_provider_new();
        gtk_css_provider_load_from_data(style,
            "button { background-image:none; background-color:#243641; color:#dfeaf1; "
            "border:1px solid #506772; border-radius:18px; padding:0; min-width:0; min-height:0; box-shadow:none; } "
            "button.controlling { background-color:#15433d; color:#c6f7e6; border-color:#388579; }",-1,nullptr);
        gtk_style_context_add_provider(gtk_widget_get_style_context(ball_),GTK_STYLE_PROVIDER(style),GTK_STYLE_PROVIDER_PRIORITY_APPLICATION);
        g_object_unref(style);
        gtk_overlay_add_overlay(GTK_OVERLAY(overlay_),ball_);
        g_signal_connect(overlay_,"get-child-position",G_CALLBACK(allocate),this);
        g_signal_connect(ball_,"button-press-event",G_CALLBACK(button),this);
        g_signal_connect(ball_,"button-release-event",G_CALLBACK(button),this);
        g_signal_connect(ball_,"motion-notify-event",G_CALLBACK(+[](GtkWidget*,GdkEventMotion* event,gpointer data) -> gboolean {
            static_cast<GtkViewerTools*>(data)->move(event->x_root,event->y_root); return TRUE;
        }),this);
        g_signal_connect(ball_,"grab-broken-event",G_CALLBACK(+[](GtkWidget* widget,GdkEventGrabBroken*,gpointer data) -> gboolean {
            auto& self = *static_cast<GtkViewerTools*>(data);
            self.drag_.cancel(); gtk_grab_remove(widget); gtk_widget_queue_allocate(self.overlay_); return TRUE;
        }),this);
        g_signal_connect(ball_,"clicked",G_CALLBACK(+[](GtkButton*,gpointer data) {
            auto& self = *static_cast<GtkViewerTools*>(data);
            self.input_->release(); self.input_->tools(false);
        }),this);
        gtk_widget_set_no_show_all(ball_,TRUE);
    }
    void fullscreen(bool enabled) {
        if (ball_) gtk_widget_set_visible(ball_,enabled);
    }
    void raise() { if (ball_) gtk_overlay_reorder_overlay(GTK_OVERLAY(overlay_),ball_,-1); }
    void destroy() {
        if (!ball_) return;
        g_signal_handlers_disconnect_by_data(overlay_,this);
        g_signal_handlers_disconnect_by_data(ball_,this);
        gtk_widget_destroy(ball_);
        g_object_unref(ball_);
        ball_ = nullptr;
    }
    void position(ViewerToolsPosition position) {
        if (ball_ && !drag_.active) { drag_.position = position; gtk_widget_queue_allocate(overlay_); }
    }
    void controlling(bool value) {
        if (!ball_) return;
        auto* context = gtk_widget_get_style_context(ball_);
        if (value) gtk_style_context_add_class(context,"controlling");
        else gtk_style_context_remove_class(context,"controlling");
    }
};
}
