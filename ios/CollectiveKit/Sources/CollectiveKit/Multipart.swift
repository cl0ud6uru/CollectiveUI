import Foundation

public enum AttachmentSizeError: LocalizedError {
    case tooLarge
    public var errorDescription: String? { "Files must be \(Multipart.maximumFileBytes / 1_048_576) MB or smaller." }
}

public enum Multipart {
    /// Matches the transport ceiling in src/lib/files/upload-limits.ts. The server enforces its configured lower limit.
    public static let maximumFileBytes = 25 * 1024 * 1024

    public struct FileBody: Sendable {
        public let url: URL
        public let boundary: String

        public func remove() { try? FileManager.default.removeItem(at: url) }
    }

    private static func header(boundary: String, fieldName: String, filename: String, mimeType: String) -> Data {
        let safeName = filename
            .replacingOccurrences(of: "\"", with: "'")
            .replacingOccurrences(of: "\r", with: " ")
            .replacingOccurrences(of: "\n", with: " ")
        return Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"\(fieldName)\"; filename=\"\(safeName)\"\r\nContent-Type: \(mimeType)\r\n\r\n".utf8)
    }

    private static func footer(boundary: String) -> Data { Data("\r\n--\(boundary)--\r\n".utf8) }

    public static func body(boundary: String, fieldName: String, filename: String, mimeType: String, data: Data) -> Data {
        var body = header(boundary: boundary, fieldName: fieldName, filename: filename, mimeType: mimeType)
        body.append(data)
        body.append(footer(boundary: boundary))
        return body
    }

    /// The caller holds security-scoped access while preparing and removes the temporary body after upload.
    public static func prepare(fileAt source: URL, mimeType: String) throws -> FileBody {
        let info = try source.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey])
        if info.isRegularFile == false { throw CocoaError(.fileReadUnsupportedScheme) }
        if let size = info.fileSize, size > maximumFileBytes { throw AttachmentSizeError.tooLarge }
        let input = try FileHandle(forReadingFrom: source)
        defer { try? input.close() }
        let boundary = "CollectiveUI-\(UUID().uuidString)"
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(boundary)
        guard FileManager.default.createFile(atPath: url.path, contents: nil, attributes: [.posixPermissions: 0o600]) else {
            throw CocoaError(.fileWriteUnknown)
        }
        let result = FileBody(url: url, boundary: boundary)
        do {
            let output = try FileHandle(forWritingTo: url)
            defer { try? output.close() }
            try output.write(contentsOf: header(boundary: boundary, fieldName: "file", filename: source.lastPathComponent, mimeType: mimeType))
            var copied = 0
            while let chunk = try input.read(upToCount: 64 * 1024), !chunk.isEmpty {
                copied += chunk.count
                guard copied <= maximumFileBytes else { throw AttachmentSizeError.tooLarge }
                try output.write(contentsOf: chunk)
            }
            try output.write(contentsOf: footer(boundary: boundary))
            try output.synchronize()
            return result
        } catch {
            result.remove()
            throw error
        }
    }
}
