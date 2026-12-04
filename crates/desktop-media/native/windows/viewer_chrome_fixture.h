#pragma once
// Generated local windows only. No desktop capture, remote session or global input.
static void viewer_chrome_check() {
    const auto require = [](bool value, const char* message) {
        if (!value) throw std::runtime_error(message);
    };
    ComPtr<ID3D11Device> device; ComPtr<ID3D11DeviceContext> context;
    check(D3D11CreateDevice(nullptr,D3D_DRIVER_TYPE_HARDWARE,nullptr,D3D11_CREATE_DEVICE_BGRA_SUPPORT,
        nullptr,0,D3D11_SDK_VERSION,&device,nullptr,&context), "Chrome test device");
    HWND host = CreateWindowExW(0,L"STATIC",L"Pixels generated chrome check",WS_OVERLAPPEDWINDOW,
        -20000,-20000,800,600,nullptr,nullptr,GetModuleHandleW(nullptr),nullptr);
    require(host!=nullptr,"Cannot create generated chrome host");
    ShowWindow(host, SW_SHOWNOACTIVATE);
    HANDLE reader=nullptr,writer=nullptr;
    require(CreatePipe(&reader,&writer,nullptr,0)!=FALSE,"Cannot create generated input pipe");
    const HANDLE old_error=GetStdHandle(STD_ERROR_HANDLE);
    SetStdHandle(STD_ERROR_HANDLE,writer);
    try {
        {
            NativePresenter view;
            RECT monitor{0,0,1920,1080};
            view.initialize(device.Get(),640,480,15,monitor,false,false,host);
            view.input_available(true); view.input_enabled(true);
            const HWND surface=FindWindowExW(host,nullptr,L"PixelsRemoteDesktopSurface",nullptr);
            require(surface!=nullptr,"Cannot find generated native surface");
            const auto origin = [&] { RECT rect{}; GetWindowRect(surface,&rect); POINT p{rect.left,rect.top}; ScreenToClient(host,&p); return p; };
            const UINT dpi=GetDpiForWindow(host);
            view.pump();
            require(origin().x==0 && origin().y==MulDiv(pab_viewer_titlebar_height,dpi,96),"Windowed surface lost titlebar inset");
            const auto update_regions = [&](std::array<uint16_t,4> ball, std::array<uint16_t,4> panel = {},
                std::array<uint16_t,4> submenu = {}) {
                std::vector<uint8_t> packet{6};
                for (const auto& bounds : {ball,panel,submenu}) {
                    for (uint16_t side : bounds) {
                        packet.push_back(uint8_t(side));
                        packet.push_back(uint8_t(side>>8));
                    }
                }
                view.cursor_update(packet);
            };
            const auto covers = [&](LONG x,LONG y, int expected_kind = COMPLEXREGION) {
                const HRGN region = CreateRectRgn(0,0,0,0);
                require(region!=nullptr,"Cannot allocate native coverage test region");
                const int kind = GetWindowRgn(surface,region);
                const bool covered = PtInRegion(region,x,y);
                DeleteObject(region);
                require(kind==expected_kind,"Unexpected Web tools cutouts in the viewer");
                return covered;
            };
            RECT parent{},child{};
            GetClientRect(host,&parent);
            const std::array<uint16_t,4> initial{4915,30146,8192,35389};
            const std::array<uint16_t,4> moved{47513,13762,50790,19005};
            const LONG original_x = parent.right/10;
            update_regions({});
            require(covers(original_x,parent.bottom/2-origin().y,SIMPLEREGION),"Titlebar button cuts into windowed video");
            update_regions({}, {8192,16384,32768,49152});
            require(!covers(parent.right/4,parent.bottom/2-origin().y),"Titlebar menu lost the WebView offset");
            require(covers(original_x,parent.bottom/2-origin().y),"Titlebar menu removes unrelated video");
            view.cursor_update({3,1});
            update_regions(initial);
            require(origin().x==0 && origin().y==0,"Fullscreen surface kept a chrome gap");
            GetClientRect(surface,&child);
            require(child.right==parent.right && child.bottom==parent.bottom,"Fullscreen video did not fill the viewer");
            require(!covers(original_x,child.bottom/2),"Initial Web tools have no hit target");
            require(covers(original_x+child.right/30,child.bottom/2),"Floating tools cutout extends beyond the Web button");
            update_regions(moved);
            require(!covers(child.right*3/4,child.bottom/4),"Web tools cutout did not move in both axes");
            require(covers(original_x,child.bottom/2),"Old Web tools cutout still intercepts video");
            SetWindowPos(host,nullptr,0,0,970,690,SWP_NOMOVE|SWP_NOACTIVATE|SWP_NOZORDER);
            view.pump();
            GetClientRect(surface,&child);
            require(!covers(child.right*3/4,child.bottom/4),"Web tools cutout did not retain its position ratio");
            require(covers(child.right/2,child.bottom/2),"Cutout removes unrelated remote video");
            update_regions(moved,{8192,16384,32768,49152},{36864,16384,55296,49152});
            require(!covers(child.right/4,child.bottom/2),"Web tools panel is covered by the video");
            require(!covers(child.right*5/8,child.bottom/2),"Web tools submenu is covered by the video");
            require(covers(child.right*17/32,child.bottom/2),"The gap between menu panels should show video");
            const auto outside = MAKELPARAM(child.right*7/8,child.bottom/2);
            SendMessageW(surface,WM_LBUTTONDOWN,MK_LBUTTON,outside);
            update_regions(moved);
            SendMessageW(surface,WM_LBUTTONUP,0,outside);
            require(covers(child.right/4,child.bottom/2),"Closed Web tools panel still cuts the video");
            require(covers(child.right*5/8,child.bottom/2),"Closed Web tools submenu still cuts the video");
            SendMessageW(surface,WM_KEYDOWN,VK_ESCAPE,0);
            SendMessageW(surface,WM_KEYDOWN,VK_ESCAPE,1LL<<30); // Autorepeat stays local.
            view.cursor_update({3,0});
            update_regions({});
            SendMessageW(surface,WM_KEYUP,VK_ESCAPE,1LL<<31);
            require(origin().x==0 && origin().y==MulDiv(pab_viewer_titlebar_height,dpi,96),"Esc exit did not restore titlebar inset");
            require(covers(original_x,parent.bottom/2-origin().y,SIMPLEREGION),"Fullscreen cutout remained after returning to the titlebar");
            view.input_enabled(false);
            view.cursor_update({3,1});
            SendMessageW(surface,WM_KEYDOWN,VK_ESCAPE,0);
            SendMessageW(surface,WM_KEYUP,VK_ESCAPE,1LL<<31);
            view.cursor_update({3,0});
            // Debug visibility is controlled by the floating tools menu.
            const std::string stats="Debug information\nState: connected\nSession: generated";
            std::vector<uint8_t> packet{2};packet.insert(packet.end(),stats.begin(),stats.end());
            view.cursor_update(packet);view.cursor_update({2});
        }
        DWORD available=0;require(PeekNamedPipe(reader,nullptr,0,nullptr,&available,nullptr)!=FALSE,"Cannot inspect generated events");
        require(available%8==0,"Unframed generated input");
        std::vector<uint8_t> events(available);DWORD read=0;
        require(ReadFile(reader,events.data(),available,&read,nullptr)!=FALSE && read==available,"Cannot read generated input");
        unsigned escapes=0,releases=0,dismissals=0;
        for (size_t i=0;i<events.size();i+=8) {
            if (events[i]==8) ++escapes;
            if (events[i]==5) ++releases;
            if (events[i]==11) ++dismissals;
            require(events[i]!=1 && events[i]!=2 && events[i]!=10,"Web tools are handled only by the WebView");
            require(!(events[i]==4 && events[i+5]==VK_ESCAPE),"Local Esc leaked to remote input");
        }
        require(escapes==2,"Esc did not exit exactly once in both input modes");
        require(releases>=1,"Held inputs were not released before local Esc");
        require(dismissals==1,"Outside click did not dismiss the Web tools panel exactly once");
        SetStdHandle(STD_ERROR_HANDLE,old_error);CloseHandle(writer);CloseHandle(reader);DestroyWindow(host);
        std::cout << "{\"layout_cases\":4,\"local_escape_modes\":2,\"remote_escape_events\":0,\"web_tools_cutout_follows_position\":true,\"web_tools_cutout_matches_button\":true,\"web_panel_click_dismissed_locally\":true,\"web_submenu_has_separate_cutout\":true}\n";
    } catch (...) {
        SetStdHandle(STD_ERROR_HANDLE,old_error);CloseHandle(writer);CloseHandle(reader);DestroyWindow(host);throw;
    }
}
