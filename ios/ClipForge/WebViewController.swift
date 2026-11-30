import Photos
import UIKit
import WebKit

/// A thin shell around the ClipForge web app. The server does all the video work;
/// this adds what a browser tab cannot: saving the finished clip to Photos and the
/// native share sheet. (Picking a video works out of the box in WKWebView.)
final class WebViewController: UIViewController, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
    private static let background = UIColor(red: 11 / 255, green: 11 / 255, blue: 16 / 255, alpha: 1)

    private let baseURL: URL = {
        let configured = Bundle.main.object(forInfoDictionaryKey: "ClipForgeURL") as? String ?? ""
        return URL(string: configured) ?? URL(string: "https://clipforge.rantech.com.my/")!
    }()

    private var webView: WKWebView!
    private let errorView = UIStackView()
    private var busy: UIAlertController?

    override var preferredStatusBarStyle: UIStatusBarStyle { .lightContent }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = Self.background

        let config = WKWebViewConfiguration()
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        config.websiteDataStore = .default() // keeps the passcode session and the current project
        config.applicationNameForUserAgent = "ClipForgeApp/1.0"
        // The web app calls window.ClipForgeApp.share(url) when this object exists.
        let bridge = """
        window.ClipForgeApp = {
          share: function (url) {
            window.webkit.messageHandlers.clipforge.postMessage({ action: 'share', url: String(url) });
          }
        };
        """
        config.userContentController.addUserScript(
            WKUserScript(source: bridge, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        config.userContentController.add(self, name: "clipforge")

        webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.isOpaque = false
        webView.backgroundColor = Self.background
        webView.scrollView.backgroundColor = Self.background
        webView.scrollView.contentInsetAdjustmentBehavior = .never // the page handles safe areas itself
        webView.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(webView)
        NSLayoutConstraint.activate([
            webView.topAnchor.constraint(equalTo: view.topAnchor),
            webView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            webView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
        ])

        buildErrorView()
        webView.load(URLRequest(url: baseURL))
    }

    private func isOurSite(_ url: URL) -> Bool {
        url.scheme == baseURL.scheme && url.host == baseURL.host && url.port == baseURL.port
    }

    // MARK: - Page loading

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url, let scheme = url.scheme else {
            decisionHandler(.allow)
            return
        }
        if ["about", "blob", "data"].contains(scheme) {
            decisionHandler(.allow)
            return
        }
        let mainFrame = navigationAction.targetFrame?.isMainFrame ?? true
        if !isOurSite(url) {
            if mainFrame {
                UIApplication.shared.open(url) // anything else opens in Safari
                decisionHandler(.cancel)
            } else {
                decisionHandler(.allow)
            }
            return
        }
        // "Save" in the web app is a download link to the clip: /media/<id>/<id>.mp4?dl
        let wantsDownload = URLComponents(url: url, resolvingAgainstBaseURL: false)?
            .queryItems?.contains { $0.name == "dl" } ?? false
        if mainFrame, wantsDownload, url.path.hasPrefix("/media/"), url.pathExtension == "mp4" {
            decisionHandler(.cancel)
            fetchClip(url, share: false)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        errorView.isHidden = true
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        let code = (error as NSError).code
        if code == NSURLErrorCancelled || code == 102 { return } // 102: a load we cancelled ourselves
        errorView.isHidden = false
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        webView.reload()
    }

    /// Links that ask for a new window (target="_blank") open in Safari.
    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url {
            if isOurSite(url) { webView.load(navigationAction.request) } else { UIApplication.shared.open(url) }
        }
        return nil
    }

    private func buildErrorView() {
        let title = UILabel()
        title.text = "Can't reach ClipForge"
        title.textColor = .white
        title.font = .systemFont(ofSize: 20, weight: .semibold)
        let body = UILabel()
        body.text = "Check your internet connection and try again."
        body.textColor = UIColor(red: 154 / 255, green: 154 / 255, blue: 176 / 255, alpha: 1)
        body.font = .systemFont(ofSize: 15)
        body.numberOfLines = 0
        body.textAlignment = .center
        let retry = UIButton(type: .system)
        retry.setTitle("Try again", for: .normal)
        retry.titleLabel?.font = .systemFont(ofSize: 17, weight: .semibold)
        retry.addTarget(self, action: #selector(retryTapped), for: .touchUpInside)

        errorView.axis = .vertical
        errorView.alignment = .center
        errorView.spacing = 12
        errorView.isLayoutMarginsRelativeArrangement = true
        errorView.layoutMargins = UIEdgeInsets(top: 0, left: 24, bottom: 0, right: 24)
        errorView.addArrangedSubview(title)
        errorView.addArrangedSubview(body)
        errorView.addArrangedSubview(retry)
        errorView.isHidden = true
        errorView.translatesAutoresizingMaskIntoConstraints = false

        let backdrop = UIView()
        backdrop.backgroundColor = Self.background
        backdrop.translatesAutoresizingMaskIntoConstraints = false
        errorView.insertSubview(backdrop, at: 0)
        view.addSubview(errorView)
        NSLayoutConstraint.activate([
            errorView.centerYAnchor.constraint(equalTo: view.centerYAnchor),
            errorView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            errorView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            backdrop.topAnchor.constraint(equalTo: view.topAnchor),
            backdrop.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            backdrop.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            backdrop.trailingAnchor.constraint(equalTo: view.trailingAnchor),
        ])
    }

    @objc private func retryTapped() {
        errorView.isHidden = true
        if webView.url == nil { webView.load(URLRequest(url: baseURL)) } else { webView.reload() }
    }

    // MARK: - Saving and sharing the finished clip

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "clipforge",
              let body = message.body as? [String: Any],
              body["action"] as? String == "share",
              let text = body["url"] as? String,
              let url = URL(string: text)
        else { return }
        fetchClip(url, share: true)
    }

    /// Downloads the clip with the web session's cookies, then saves it to Photos or opens the share sheet.
    private func fetchClip(_ url: URL, share: Bool) {
        guard isOurSite(url), busy == nil else { return }
        let alert = UIAlertController(
            title: share ? "Getting your clip ready…" : "Saving your clip…", message: nil, preferredStyle: .alert)
        busy = alert
        present(alert, animated: true) { [weak self] in
            guard let self = self else { return }
            self.webView.configuration.websiteDataStore.httpCookieStore.getAllCookies { cookies in
                var request = URLRequest(url: url)
                let host = url.host ?? ""
                let ours = cookies.filter { cookie in
                    let domain = cookie.domain.hasPrefix(".") ? String(cookie.domain.dropFirst()) : cookie.domain
                    return host == domain || host.hasSuffix("." + domain)
                }
                for (name, value) in HTTPCookie.requestHeaderFields(with: ours) {
                    request.setValue(value, forHTTPHeaderField: name)
                }
                URLSession.shared.downloadTask(with: request) { temp, response, _ in
                    var file: URL?
                    if let temp = temp, (response as? HTTPURLResponse)?.statusCode == 200 {
                        let name = "clipforge-\(Int(Date().timeIntervalSince1970)).mp4"
                        let dest = FileManager.default.temporaryDirectory.appendingPathComponent(name)
                        try? FileManager.default.removeItem(at: dest)
                        if (try? FileManager.default.moveItem(at: temp, to: dest)) != nil { file = dest }
                    }
                    DispatchQueue.main.async { self.finish(file, share: share) }
                }.resume()
            }
        }
    }

    private func finish(_ file: URL?, share: Bool) {
        let alert = busy
        busy = nil
        let next: () -> Void = { [weak self] in
            guard let self = self else { return }
            guard let file = file else {
                self.notify("The clip could not be downloaded. Please try again.")
                return
            }
            if share {
                let sheet = UIActivityViewController(activityItems: [file], applicationActivities: nil)
                sheet.popoverPresentationController?.sourceView = self.view
                sheet.popoverPresentationController?.sourceRect = CGRect(
                    x: self.view.bounds.midX, y: self.view.bounds.midY, width: 0, height: 0)
                self.present(sheet, animated: true)
            } else {
                self.saveToPhotos(file)
            }
        }
        if let alert = alert { alert.dismiss(animated: true, completion: next) } else { next() }
    }

    private func saveToPhotos(_ file: URL) {
        PHPhotoLibrary.requestAuthorization(for: .addOnly) { status in
            guard status == .authorized || status == .limited else {
                DispatchQueue.main.async {
                    self.notify("Allow ClipForge to add to Photos in Settings, then save again.")
                }
                return
            }
            PHPhotoLibrary.shared().performChanges({
                PHAssetChangeRequest.creationRequestForAssetFromVideo(atFileURL: file)
            }, completionHandler: { saved, _ in
                DispatchQueue.main.async {
                    self.notify(saved ? "Saved to Photos" : "The clip could not be saved. Please try again.")
                }
            })
        }
    }

    private func notify(_ text: String) {
        let alert = UIAlertController(title: text, message: nil, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "OK", style: .default))
        present(alert, animated: true)
    }
}
