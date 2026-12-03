import Foundation

/// Shared bounded `.typ` file walker, project file signature calculator,
/// and string-aware comment/raw-block stripper used by Search Overlay and Graph View.
enum NativeTypstScannerSupport {
  static func readSource(at file: URL, maxBytes: Int = 256 * 1024) -> String? {
    guard let size = (try? file.resourceValues(forKeys: [.fileSizeKey]))?.fileSize,
          size <= maxBytes, let handle = try? FileHandle(forReadingFrom: file) else { return nil }
    defer { try? handle.close() }
    guard let data = try? handle.read(upToCount: maxBytes + 1), data.count <= maxBytes else { return nil }
    return String(data: data, encoding: .utf8)
  }

  static func collectTypstFiles(in root: String, maxFiles: Int = 40, maxEntries: Int = 4096) -> [URL] {
    let fm = FileManager.default
    let rootURL = URL(fileURLWithPath: root, isDirectory: true).standardizedFileURL
    let resolvedRoot = rootURL.resolvingSymlinksInPath().path
    let keys: Set<URLResourceKey> = [.isDirectoryKey, .isRegularFileKey, .isHiddenKey, .isSymbolicLinkKey]
    var files: [URL] = []
    var remaining = maxEntries
    func scan(_ dir: URL, depth: Int) {
      guard depth <= 3, files.count < maxFiles, remaining > 0,
            let directory = fm.enumerator(at: dir, includingPropertiesForKeys: Array(keys),
                                          options: .skipsSubdirectoryDescendants) else { return }
      var entries: [URL] = []
      while remaining > 0, let entry = directory.nextObject() as? URL {
        remaining -= 1
        entries.append(entry)
      }
      for entry in entries.sorted(by: { $0.lastPathComponent < $1.lastPathComponent }) {
        guard files.count < maxFiles else { return }
        guard let values = try? entry.resourceValues(forKeys: keys),
              values.isHidden != true, values.isSymbolicLink != true else { continue }
        let resolvedEntry = entry.resolvingSymlinksInPath().path
        guard pathIsInside(resolvedEntry, directory: resolvedRoot) else { continue }
        if values.isDirectory == true {
          scan(entry, depth: depth + 1)
        } else if values.isRegularFile == true && entry.pathExtension == "typ" {
          files.append(entry)
        }
      }
    }
    scan(rootURL, depth: 0)
    return files
  }

  static func projectSignature(root: String, entry: String, maxFiles: Int = 40) -> String {
    var parts: [String] = [root, entry]
    for file in collectTypstFiles(in: root, maxFiles: maxFiles) {
      let values = try? file.resourceValues(forKeys: [.contentModificationDateKey, .fileSizeKey])
      let mtime = values?.contentModificationDate?.timeIntervalSince1970 ?? 0
      let size = values?.fileSize ?? 0
      parts.append("\(file.path)|\(mtime)|\(size)")
    }
    return parts.joined(separator: "\n")
  }

  /// Strips nested `/* ... */` block comments, `// ...` line comments (preserving `://`),
  /// and raw spans of any delimiter length, while respecting quoted strings.
  static func stripCommentsAndRawBlocks(_ input: String) -> String {
    var output = ""
    output.reserveCapacity(input.count)
    let chars = Array(input)
    var i = 0
    var inString = false
    while i < chars.count {
      if inString {
        output.append(chars[i])
        if chars[i] == "\\" && i + 1 < chars.count {
          output.append(chars[i + 1])
          i += 2
          continue
        }
        if chars[i] == "\"" { inString = false }
        i += 1
        continue
      }
      if chars[i] == "\"" {
        inString = true
        output.append(chars[i])
        i += 1
        continue
      }
      if i + 1 < chars.count && chars[i] == "/" && chars[i + 1] == "*" {
        i += 2
        var depth = 1
        while i < chars.count && depth > 0 {
          if i + 1 < chars.count && chars[i] == "/" && chars[i + 1] == "*" {
            depth += 1; i += 2
          } else if i + 1 < chars.count && chars[i] == "*" && chars[i + 1] == "/" {
            depth -= 1; i += 2
          } else {
            if chars[i] == "\n" { output.append("\n") }
            i += 1
          }
        }
        continue
      }
      if i + 1 < chars.count && chars[i] == "/" && chars[i + 1] == "/" {
        let isURL = i > 0 && chars[i - 1] == ":"
        if !isURL {
          while i < chars.count && chars[i] != "\n" { i += 1 }
          continue
        }
      }
      if chars[i] == "\\", i + 1 < chars.count,
         chars[i + 1] == "`" || chars[i + 1] == "\\" {
        output.append(chars[i])
        output.append(chars[i + 1])
        i += 2
        continue
      }
      if chars[i] == "`" {
        let start = i
        while i < chars.count && chars[i] == "`" { i += 1 }
        let delimiterLength = i - start
        output.append(" ")
        while i < chars.count {
          if chars[i] == "`" {
            let runStart = i
            while i < chars.count && chars[i] == "`" && i - runStart < delimiterLength { i += 1 }
            if i - runStart == delimiterLength { break }
          } else {
            if chars[i] == "\n" { output.append("\n") }
            i += 1
          }
        }
        continue
      }
      output.append(chars[i])
      i += 1
    }
    return output
  }

  /// Replaces characters inside quoted string literals (`"..."`) with spaces (preserving newlines and quotes).
  static func maskStringLiterals(_ input: String) -> String {
    var output = ""
    output.reserveCapacity(input.count)
    let chars = Array(input)
    var i = 0
    while i < chars.count {
      if chars[i] == "\"" {
        output.append("\"")
        i += 1
        while i < chars.count {
          if chars[i] == "\\" && i + 1 < chars.count {
            output.append(String(repeating: " ", count: 1 + String(chars[i + 1]).utf16.count))
            i += 2
            continue
          }
          if chars[i] == "\"" {
            output.append("\"")
            i += 1
            break
          }
          output.append(chars[i] == "\n" ? "\n" : String(repeating: " ", count: String(chars[i]).utf16.count))
          i += 1
        }
      } else {
        output.append(chars[i])
        i += 1
      }
    }
    return output
  }
}
