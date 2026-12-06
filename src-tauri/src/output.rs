use tauri::{
    webview::{NewWindowFeatures, NewWindowResponse},
    AppHandle, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, Wry,
};
use webview2_com::{
    ContainsFullScreenElementChangedEventHandler, WindowCloseRequestedEventHandler,
};

pub const LABEL: &str = "output";

pub fn open(app: &AppHandle, url: Url, features: NewWindowFeatures) -> NewWindowResponse<Wry> {
    if url.as_str() != "about:blank" {
        return NewWindowResponse::Deny;
    }

    let output = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::External(url))
        .window_features(features)
        .title("NodesDevil Output")
        .on_document_title_changed(|window, title| {
            if !title.is_empty() {
                let _ = window.set_title(&title);
            }
        })
        .build();
    match output {
        Ok(window) => {
            bind_webview_events(&window);
            NewWindowResponse::Create { window }
        }
        Err(error) => {
            eprintln!("Could not open the output window: {error}");
            NewWindowResponse::Deny
        }
    }
}

fn bind_webview_events(window: &WebviewWindow) {
    let fullscreen_window = window.clone();
    let close_window = window.clone();
    let result = window.with_webview(move |platform| {
        // WebView2 changes the document state and leaves resizing the host window to the app.
        let register = || unsafe {
            let webview = platform.controller().CoreWebView2()?;
            let fullscreen =
                ContainsFullScreenElementChangedEventHandler::create(Box::new(move |sender, _| {
                    if let Some(sender) = sender {
                        let mut active = Default::default();
                        sender.ContainsFullScreenElement(&mut active)?;
                        if let Err(error) = fullscreen_window.set_fullscreen(active.as_bool()) {
                            eprintln!("Could not toggle output fullscreen: {error}");
                        }
                    }
                    Ok(())
                }));
            webview.add_ContainsFullScreenElementChanged(&fullscreen, &mut 0)?;
            // A script close also needs to remove the enclosing Tauri window.
            let close = WindowCloseRequestedEventHandler::create(Box::new(move |_, _| {
                let _ = close_window.close();
                Ok(())
            }));
            webview.add_WindowCloseRequested(&close, &mut 0)
        };
        if let Err(error) = register() {
            eprintln!("Could not attach output window events: {error}");
        }
    });
    if let Err(error) = result {
        eprintln!("Could not access the output webview: {error}");
    }
}
