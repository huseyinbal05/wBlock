//
//  FilterUpdateResponseClassifier.swift
//  wBlockCoreService
//
//  Shared response classification for manual and background filter updates.
//

import Foundation
import CryptoKit

public enum FilterUpdateResponseStatus: Equatable {
    case notModified
    case updatedContent
    case unchangedContent
    case invalidContent
    case unexpectedStatus(Int)
}

public struct NormalizedFilterContent: Sendable {
    public let content: String
    public let sha256Hex: String
    public let strippedDirectives: [String]
    public let hasDiffMetadata: Bool

    public init(content: String, sha256Hex: String, strippedDirectives: [String], hasDiffMetadata: Bool) {
        self.content = content
        self.sha256Hex = sha256Hex
        self.strippedDirectives = strippedDirectives
        self.hasDiffMetadata = hasDiffMetadata
    }
}

public enum FilterUpdateResponseClassifier {
    /// `localData` and `localNormalizedDigest` are read only when needed for a 200.
    /// See `compareContent` for `usedFallbackMirror` and `localNormalizedDigest`.
    public static func classify(
        statusCode: Int,
        responseData: Data?,
        localData: @autoclosure () -> Data?,
        usedFallbackMirror: Bool = false,
        localNormalizedDigest: @autoclosure () -> String? = nil
    ) -> FilterUpdateResponseStatus {
        classifyWithNormalized(
            statusCode: statusCode,
            responseData: responseData,
            localData: localData(),
            usedFallbackMirror: usedFallbackMirror,
            localNormalizedDigest: localNormalizedDigest()
        ).status
    }

    /// Classifies the HTTP response and, when the content updated, returns the
    /// normalized content + SHA-256 digest computed during comparison so downstream
    /// processing does not decode, normalize, or hash the same body again.
    public static func classifyWithNormalized(
        statusCode: Int,
        responseData: Data?,
        localData: @autoclosure () -> Data?,
        usedFallbackMirror: Bool = false,
        localNormalizedDigest: @autoclosure () -> String? = nil
    ) -> (status: FilterUpdateResponseStatus, normalized: NormalizedFilterContent?) {
        switch statusCode {
        case 304:
            return (.notModified, nil)
        case 200:
            guard let responseData, looksLikeFilterListData(responseData) else {
                return (.invalidContent, nil)
            }
            let comparison = compareContent(
                remoteData: responseData,
                localData: localData(),
                usedFallbackMirror: usedFallbackMirror,
                localNormalizedDigest: localNormalizedDigest()
            )
            return (comparison.differs ? .updatedContent : .unchangedContent, comparison.normalized)
        default:
            return (.unexpectedStatus(statusCode), nil)
        }
    }

    public static func looksLikeFilterListData(_ data: Data) -> Bool {
        guard !data.isEmpty else { return false }
        let prefix = data.prefix(2048)
        // A bounded sniff can end inside a UTF-8 scalar. Trim only the incomplete
        // tail; the downloader still validates the complete body before saving it.
        let maxTrim = data.count > prefix.count ? 3 : 0
        guard let text = (0...maxTrim).lazy.compactMap({ trim in
            String(data: prefix.dropLast(trim), encoding: .utf8)
        }).first else { return false }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard trimmed != "404: not found",
              !trimmed.hasPrefix("<!doctype html"), !trimmed.hasPrefix("<html") else { return false }
        return true
    }

    public static func isRetryable(statusCode: Int) -> Bool {
        statusCode == 403 || statusCode == 404 || statusCode == 408 || statusCode == 429 || statusCode >= 500
    }

    /// Lowercase hex SHA-256, the digest form stored with pending revisions.
    public static func sha256Hex(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    /// Saved lists are normalized (LF line endings, unsupported directives dropped),
    /// so the remote body is compared in that form. Comparing raw bytes reported
    /// every CRLF list as changed whenever the server sent a 200 instead of a 304.
    ///
    /// A fallback mirror can lag the primary by a few releases. Its older copy is
    /// not an update, or applying it makes the next check offer the newer one
    /// again, so the older-version guard applies only when `usedFallbackMirror`
    /// is true. A rollback on the primary URL is applied.
    ///
    /// Saved lists that include other files are stored expanded, so their bytes
    /// never equal the unexpanded remote body. When `localNormalizedDigest` (the
    /// SHA-256 of the normalized, unexpanded body from the last download) is
    /// given, it is compared instead of the saved bytes.
    public static func contentDiffers(
        remoteData: Data,
        localData: @autoclosure () -> Data?,
        usedFallbackMirror: Bool = false,
        localNormalizedDigest: String? = nil
    ) -> Bool {
        compareContent(
            remoteData: remoteData,
            localData: localData(),
            usedFallbackMirror: usedFallbackMirror,
            localNormalizedDigest: localNormalizedDigest
        ).differs
    }

    public static func compareContent(
        remoteData: Data,
        localData: @autoclosure () -> Data?,
        usedFallbackMirror: Bool = false,
        localNormalizedDigest: String? = nil
    ) -> (differs: Bool, normalized: NormalizedFilterContent?) {
        // When we have a stored digest of the normalized pre-expansion body and did not
        // fall back to a potentially stale mirror, skip reading the full saved file from disk.
        if localNormalizedDigest == nil || usedFallbackMirror {
            guard let local = localData() else { return (true, nil) }
            guard remoteData != local else { return (false, nil) }
            let decoded = decodeRemoteText(remoteData)
            if usedFallbackMirror,
               let remoteVersion = numericVersion(decoded.text),
               let localVersion = numericVersion(String(decoding: local.prefix(16_384), as: UTF8.self)),
               UserScript.isVersionNewer(localVersion, than: remoteVersion) {
                return (false, nil)
            }
            return finishComparison(
                decoded: decoded,
                local: local,
                localNormalizedDigest: localNormalizedDigest
            )
        }

        return finishComparison(
            decoded: decodeRemoteText(remoteData),
            local: nil,
            localNormalizedDigest: localNormalizedDigest
        )
    }

    private static func decodeRemoteText(_ remoteData: Data) -> (text: String, isStrictUTF8: Bool) {
        if let strict = String(data: remoteData, encoding: .utf8) {
            return (strict, true)
        }
        return (String(decoding: remoteData, as: UTF8.self), false)
    }

    private static func finishComparison(
        decoded: (text: String, isStrictUTF8: Bool),
        local: Data?,
        localNormalizedDigest: String?
    ) -> (differs: Bool, normalized: NormalizedFilterContent?) {
        var strippedDirectives: [String] = []
        let content = FilterListContentProcessing.normalizedContent(from: decoded.text) {
            if !strippedDirectives.contains($0) { strippedDirectives.append($0) }
        }

        let computedDigest: String?
        if let localNormalizedDigest {
            let digest = DigestSupport.sha256Hex(content)
            guard digest != localNormalizedDigest else { return (false, nil) }
            computedDigest = digest
        } else if let local {
            var normalizedCopy = content
            guard !normalizedCopy.withUTF8({ local.elementsEqual($0) }) else { return (false, nil) }
            computedDigest = nil
        } else {
            computedDigest = nil
        }

        guard decoded.isStrictUTF8 else { return (true, nil) }
        return (
            true,
            NormalizedFilterContent(
                content: content,
                sha256Hex: computedDigest ?? DigestSupport.sha256Hex(content),
                strippedDirectives: strippedDirectives,
                hasDiffMetadata: FilterDiffUpdater.parseMetadata(from: decoded.text) != nil
            )
        )
    }

    /// Only dotted numbers order reliably; some lists stamp a date instead.
    private static func numericVersion(_ content: String) -> String? {
        guard let version = FilterListContentProcessing.parseMetadata(from: content).version,
              version.split(separator: ".", omittingEmptySubsequences: false)
                .allSatisfy({ !$0.isEmpty && $0.allSatisfy { $0.isASCII && $0.isNumber } })
        else { return nil }
        return version
    }
}
