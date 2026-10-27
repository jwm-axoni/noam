import Foundation
import Tauri
import UIKit
import UniformTypeIdentifiers
import WebKit

/// Folders the person picked from the Files app (iCloud Drive, another app's
/// "On My iPhone" folder) and the grants that keep them reachable.
///
/// iOS lets an app into a folder outside its own container only through the
/// document picker, and only while it holds a security-scoped grant. A grant
/// ends when the app quits, so every picked folder is saved as a bookmark
/// (UserDefaults, keyed by the path it had when it was saved) and `load`
/// resolves them all and re-opens access before the webview loads. From then
/// on Rust reads and writes those folders with plain paths.

struct PickedFolder: Encodable {
  let path: String
  let name: String
  let external: Bool
}

struct PickResult: Encodable {
  let folder: PickedFolder?
}

struct MovedFolder: Encodable {
  let from: String
  let to: String
}

struct MovedResult: Encodable {
  let moved: [MovedFolder]
}

struct ForgetArgs: Decodable {
  let path: String
}

struct DownloadArgs: Decodable {
  let path: String
}

private let bookmarksKey = "noam.folderAccess.bookmarks"

class FolderAccessPlugin: Plugin, UIDocumentPickerDelegate {
  /// Folders whose grant is open right now, by current path.
  private var open: [String: URL] = [:]
  /// Saved folders whose path changed since they were saved, found at launch.
  private var moved: [MovedFolder] = []
  private var pending: Invoke?

  override func load(webview: WKWebView) {
    restoreAll()
  }

  // MARK: - Bookmarks

  private func savedBookmarks() -> [String: Data] {
    UserDefaults.standard.dictionary(forKey: bookmarksKey) as? [String: Data] ?? [:]
  }

  private func save(_ bookmarks: [String: Data]) {
    UserDefaults.standard.set(bookmarks, forKey: bookmarksKey)
  }

  /// Resolve every saved bookmark and open its grant. A bookmark iOS reports
  /// as stale is re-saved; one that no longer resolves is kept, so a folder on
  /// a drive that is briefly unavailable comes back on a later launch.
  private func restoreAll() {
    var next: [String: Data] = [:]
    for (savedPath, data) in savedBookmarks() {
      var stale = false
      guard
        let url = try? URL(resolvingBookmarkData: data, options: [], relativeTo: nil, bookmarkDataIsStale: &stale)
      else {
        next[savedPath] = data
        continue
      }
      _ = url.startAccessingSecurityScopedResource()
      let path = appPath(url)
      open[path] = url
      var bookmark = data
      if stale, let fresh = try? url.bookmarkData(options: [], includingResourceValuesForKeys: nil, relativeTo: nil) {
        bookmark = fresh
      }
      next[path] = bookmark
      if path != savedPath {
        moved.append(MovedFolder(from: savedPath, to: path))
      }
    }
    save(next)
  }

  /// iCloud Drive keeps files it has offloaded as hidden `.<name>.icloud`
  /// placeholders. Ask for each one, so a vault opened on the phone fills in
  /// rather than showing only the notes this device happened to have. Only
  /// ever the vault folder itself: a grant can be a PARENT picked to make a
  /// vault in, and downloading all of that would fill the phone with files
  /// that aren't notes.
  private func downloadInBackground(_ root: URL) {
    DispatchQueue.global(qos: .utility).async {
      let fm = FileManager.default
      guard let walker = fm.enumerator(at: root, includingPropertiesForKeys: nil, options: []) else { return }
      for case let url as URL in walker {
        let name = url.lastPathComponent
        if name == ".context" {
          walker.skipDescendants()
          continue
        }
        guard name.hasPrefix("."), name.hasSuffix(".icloud"), name.count > 8 else { continue }
        let real = url.deletingLastPathComponent()
          .appendingPathComponent(String(name.dropFirst().dropLast(".icloud".count)))
        try? fm.startDownloadingUbiquitousItem(at: real)
      }
    }
  }

  // MARK: - Commands

  @objc public func pickFolder(_ invoke: Invoke) {
    DispatchQueue.main.async {
      // A second request while the picker is up answers the first with nothing.
      self.pending?.resolve(PickResult(folder: nil))
      self.pending = invoke
      let picker = UIDocumentPickerViewController(forOpeningContentTypes: [UTType.folder], asCopy: false)
      picker.delegate = self
      picker.allowsMultipleSelection = false
      picker.modalPresentationStyle = .formSheet
      guard let presenter = self.topViewController() else {
        self.pending = nil
        invoke.reject("No window to show the folder picker in")
        return
      }
      presenter.present(picker, animated: true)
    }
  }

  /// Fill in a vault folder that was just opened, if it sits under a picked
  /// folder. A vault in the app's own storage is never offloaded, so nothing.
  @objc public func downloadFolder(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(DownloadArgs.self)
    let covered = open.keys.contains { args.path == $0 || args.path.hasPrefix($0 + "/") }
    if covered {
      downloadInBackground(URL(fileURLWithPath: args.path, isDirectory: true))
    }
    invoke.resolve()
  }

  @objc public func movedFolders(_ invoke: Invoke) {
    invoke.resolve(MovedResult(moved: moved))
  }

  @objc public func forgetFolder(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(ForgetArgs.self)
    var bookmarks = savedBookmarks()
    bookmarks.removeValue(forKey: args.path)
    save(bookmarks)
    if let url = open.removeValue(forKey: args.path) {
      url.stopAccessingSecurityScopedResource()
    }
    invoke.resolve()
  }

  // MARK: - UIDocumentPickerDelegate

  func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
    guard let invoke = pending else { return }
    pending = nil
    guard let url = urls.first else {
      invoke.resolve(PickResult(folder: nil))
      return
    }
    _ = url.startAccessingSecurityScopedResource()
    let path = appPath(url)
    let name = url.lastPathComponent
    if isInsideOwnContainer(url) {
      // The app can always reach its own Documents; no grant to keep.
      url.stopAccessingSecurityScopedResource()
      invoke.resolve(PickResult(folder: PickedFolder(path: path, name: name, external: false)))
      return
    }
    do {
      let bookmark = try url.bookmarkData(options: [], includingResourceValuesForKeys: nil, relativeTo: nil)
      var bookmarks = savedBookmarks()
      bookmarks[path] = bookmark
      save(bookmarks)
      open[path] = url
      invoke.resolve(PickResult(folder: PickedFolder(path: path, name: name, external: true)))
    } catch {
      url.stopAccessingSecurityScopedResource()
      invoke.reject("Couldn't keep access to \(name): \(error.localizedDescription)")
    }
  }

  func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
    pending?.resolve(PickResult(folder: nil))
    pending = nil
  }

  // MARK: - Helpers

  /// The path the rest of the app uses for `url`. The picker hands back
  /// `/private/var/mobile/…` where the vaults root and the recents list say
  /// `/var/mobile/…` (the same folder through a symlink), and two spellings
  /// of one folder would list one vault twice.
  private func appPath(_ url: URL) -> String {
    let path = url.standardizedFileURL.path
    if path.hasPrefix("/private/var/") {
      return String(path.dropFirst("/private".count))
    }
    return path
  }

  private func isInsideOwnContainer(_ url: URL) -> Bool {
    guard let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first else {
      return false
    }
    let home = docs.deletingLastPathComponent().resolvingSymlinksInPath().standardizedFileURL.path
    let path = url.resolvingSymlinksInPath().standardizedFileURL.path
    return path == home || path.hasPrefix(home + "/")
  }

  private func topViewController() -> UIViewController? {
    var top = manager.viewController
    while let presented = top?.presentedViewController {
      top = presented
    }
    return top
  }
}

@_cdecl("init_plugin_folder_access")
func initPlugin() -> Plugin {
  return FolderAccessPlugin()
}
