//
//  AdGuardSyntaxHighlighter.swift
//  wBlock
//

import Foundation

#if canImport(AppKit)
import AppKit
#elseif canImport(UIKit)
import UIKit
#endif

struct AdGuardSyntaxHighlighter {

    // MARK: - Platform typealiases

    #if canImport(AppKit)
    typealias PlatformColor = NSColor
    typealias PlatformFont = NSFont
    #elseif canImport(UIKit)
    typealias PlatformColor = UIColor
    typealias PlatformFont = UIFont
    #endif

    // MARK: - Theme

    struct Theme {
        let comment: PlatformColor
        let sectionHeader: PlatformColor
        let elementHiding: PlatformColor
        let urlBlocking: PlatformColor
        let exception: PlatformColor
        let modifier: PlatformColor
        let extendedCSS: PlatformColor
        let scriptlet: PlatformColor
        let htmlFiltering: PlatformColor
        let regexPattern: PlatformColor
        let defaultText: PlatformColor

        /// Custom amber for HTML filtering rules (systemYellow has poor contrast on light backgrounds)
        private static let amberColor = PlatformColor(red: 0.8, green: 0.6, blue: 0.0, alpha: 1.0)

        static var `default`: Theme {
            #if canImport(AppKit)
            return Theme(
                comment: NSColor.secondaryLabelColor,
                sectionHeader: NSColor.secondaryLabelColor,
                elementHiding: NSColor.systemPurple,
                urlBlocking: NSColor.systemBlue,
                exception: NSColor.systemGreen,
                modifier: NSColor.systemOrange,
                extendedCSS: NSColor.systemTeal,
                scriptlet: NSColor.systemPink,
                htmlFiltering: amberColor,
                regexPattern: NSColor.systemCyan,
                defaultText: NSColor.labelColor
            )
            #else
            return Theme(
                comment: UIColor.secondaryLabel,
                sectionHeader: UIColor.secondaryLabel,
                elementHiding: UIColor.systemPurple,
                urlBlocking: UIColor.systemBlue,
                exception: UIColor.systemGreen,
                modifier: UIColor.systemOrange,
                extendedCSS: UIColor.systemTeal,
                scriptlet: UIColor.systemPink,
                htmlFiltering: amberColor,
                regexPattern: UIColor.systemCyan,
                defaultText: UIColor.label
            )
            #endif
        }
    }

    /// Semantic token categories used by `tokenize(_:)`.
    ///
    /// Each `TokenType` maps deterministically to a highlight `Theme` color (`.plain`
    /// maps to `defaultText`). `SyntaxHighlightingTextView` and `tokenize(_:)` share
    /// these categories so tests can assert against a stable vocabulary independent of
    /// the attributed-string run layout.
    enum TokenType: String, Equatable {
        case plain
        case comment
        case sectionHeader
        case elementHiding
        case urlBlocking
        case exception
        case modifier
        case extendedCSS
        case scriptlet
        case htmlFiltering
        case regexPattern
    }

    // MARK: - Rule patterns

    private static let sectionHeaderRegex = compileRegex(#"^\[.+\]\s*$"#)
    private static let scriptletRegex = compileRegex(#"^.+?#%#"#)
    private static let htmlFilteringRegex = compileRegex(#"^.+?\$\$"#)
    private static let elementHidingRegex = compileRegex(#"(##|#@#|#\?#|#\$#)"#)
    private static let modifierRegex = compileRegex(#"\$(~?[\w-]+(?:=[^,\s]*)?(?:,~?[\w-]+(?:=[^,\s]*)?)*)$"#)
    private static let extendedCSSRegex = compileRegex(#":(has|contains|matches-css|matches-attr|matches-property|if|if-not|nth-ancestor|upward|xpath|remove|remove-attr|remove-class|not)\("#)
    private static let regexPatternRegex = compileRegex(#"^/.*/$"#)

    private static func compileRegex(_ pattern: String) -> NSRegularExpression {
        // swiftlint:disable:next force_try
        try! NSRegularExpression(pattern: pattern)
    }

    private struct LineScan {
        let firstByte: UInt8
        let secondByte: UInt8?
        let lastByte: UInt8
        let byteCount: Int
        let utf16Length: Int
        let hasHash: Bool
        let hasDollar: Bool
        let hasColon: Bool
        let hasOpenParen: Bool
        let hasScriptletMarker: Bool
        let hasHTMLMarker: Bool

        static func scan(_ bytes: UnsafeBufferPointer<UInt8>, start: Int, end: Int) -> LineScan {
            let count = end - start
            guard count > 0 else {
                return LineScan(
                    firstByte: 0, secondByte: nil, lastByte: 0, byteCount: 0, utf16Length: 0,
                    hasHash: false, hasDollar: false, hasColon: false, hasOpenParen: false,
                    hasScriptletMarker: false, hasHTMLMarker: false
                )
            }
            let first = bytes[start]
            let second: UInt8? = count > 1 ? bytes[start + 1] : nil
            let last = bytes[end - 1]

            // Comment fast path: `!` or `#` not followed by a cosmetic marker byte.
            if first == UInt8(ascii: "!") || (first == UInt8(ascii: "#") && !isCosmeticMarkerSecondByte(second)) {
                return LineScan(
                    firstByte: first, secondByte: second, lastByte: last, byteCount: count,
                    utf16Length: utf16Count(bytes, start: start, end: end),
                    hasHash: false, hasDollar: false, hasColon: false, hasOpenParen: false,
                    hasScriptletMarker: false, hasHTMLMarker: false
                )
            }

            var utf16Length = 0
            var hasHash = false
            var hasDollar = false
            var hasColon = false
            var hasOpenParen = false
            var hasScriptletMarker = false
            var hasHTMLMarker = false

            var i = start
            while i < end {
                let b = bytes[i]
                if (b & 0xC0) != 0x80 {
                    utf16Length += b >= 0xF0 ? 2 : 1
                }
                switch b {
                case UInt8(ascii: "#"):
                    hasHash = true
                    if !hasScriptletMarker, i > start, i + 2 < end,
                       bytes[i + 1] == UInt8(ascii: "%"), bytes[i + 2] == UInt8(ascii: "#") {
                        hasScriptletMarker = true
                    }
                case UInt8(ascii: "$"):
                    hasDollar = true
                    if !hasHTMLMarker, i > start, i + 1 < end, bytes[i + 1] == UInt8(ascii: "$") {
                        hasHTMLMarker = true
                    }
                case UInt8(ascii: ":"):
                    hasColon = true
                case UInt8(ascii: "("):
                    hasOpenParen = true
                default:
                    break
                }
                i += 1
            }

            return LineScan(
                firstByte: first, secondByte: second, lastByte: last, byteCount: count,
                utf16Length: utf16Length, hasHash: hasHash, hasDollar: hasDollar,
                hasColon: hasColon, hasOpenParen: hasOpenParen,
                hasScriptletMarker: hasScriptletMarker, hasHTMLMarker: hasHTMLMarker
            )
        }

        private static func utf16Count(_ bytes: UnsafeBufferPointer<UInt8>, start: Int, end: Int) -> Int {
            var length = 0
            var i = start
            while i < end {
                let b = bytes[i]
                if (b & 0xC0) != 0x80 {
                    length += b >= 0xF0 ? 2 : 1
                }
                i += 1
            }
            return length
        }

        static func isCosmeticMarkerSecondByte(_ byte: UInt8?) -> Bool {
            guard let byte else { return false }
            return byte == UInt8(ascii: "#")
                || byte == UInt8(ascii: "@")
                || byte == UInt8(ascii: "?")
                || byte == UInt8(ascii: "%")
                || byte == UInt8(ascii: "$")
        }
    }

    private let theme: Theme
    private let baseFont: PlatformFont
    private let italicFont: PlatformFont
    private let defaultAttributes: [NSAttributedString.Key: Any]

    // MARK: - Init

    init(theme: Theme = .default, fontSize: CGFloat = 13) {
        self.theme = theme

        #if canImport(AppKit)
        self.baseFont = NSFont.monospacedSystemFont(ofSize: fontSize, weight: .regular)
        self.italicFont = NSFontManager.shared.convert(baseFont, toHaveTrait: .italicFontMask)
        #else
        self.baseFont = UIFont.monospacedSystemFont(ofSize: fontSize, weight: .regular)
        if let descriptor = baseFont.fontDescriptor.withSymbolicTraits(.traitItalic) {
            self.italicFont = UIFont(descriptor: descriptor, size: fontSize)
        } else {
            self.italicFont = baseFont
        }
        #endif

        self.defaultAttributes = [
            .foregroundColor: theme.defaultText,
            .font: baseFont
        ]
    }

    // MARK: - Highlight

    func highlight(_ text: String) -> NSAttributedString {
        guard !text.isEmpty else { return NSAttributedString() }

        let result = NSMutableAttributedString(string: text, attributes: defaultAttributes)
        // Use the NSString-backed backing string for NSRegularExpression so repeated
        // subrange matching avoids re-bridging native Swift String storage per call.
        let regexText = result.string
        var utf8Text = text
        utf8Text.makeContiguousUTF8()

        result.beginEditing()
        defer { result.endEditing() }

        let applied: Void? = utf8Text.utf8.withContiguousStorageIfAvailable { bytes in
            var start = 0
            var utf16Offset = 0
            var index = 0
            let count = bytes.count
            while index <= count {
                if index == count || bytes[index] == 0x0A {
                    if index > start {
                        let scan = LineScan.scan(bytes, start: start, end: index)
                        let lineRange = NSRange(location: utf16Offset, length: scan.utf16Length)
                        applyLineAttributes(scan: scan, to: result, in: regexText, lineRange: lineRange)
                        utf16Offset += scan.utf16Length
                    }
                    utf16Offset += 1
                    start = index + 1
                }
                index += 1
            }
        }
        if applied == nil {
            highlightFallback(regexText, into: result)
        }

        return result
    }

    /// Tokenizes `text` into ordered `(TokenType, substring)` pairs covering every
    /// character (line breaks included). Suitable for unit testing the classifier
    /// without round-tripping through an `NSAttributedString`. The visible output
    /// of `highlight(_:)` is produced from the same per-line classification, so the
    /// two are guaranteed to agree.
    ///
    /// Each input line is classified as follows:
    /// 1. If a full-line pattern matches, the whole line gets that pattern's type.
    /// 2. Otherwise every character starts as `.plain`, then each inline pattern
    ///    overwrites the types of its matched ranges in declaration order (later
    ///    patterns win on overlap), reproducing the prior overlay coloring.
    /// Consecutive equal-type characters are merged into one token.
    func tokenize(_ text: String) -> [(token: TokenType, str: String)] {
        let lines = text.split(separator: "\n", omittingEmptySubsequences: false)
        var result: [(token: TokenType, str: String)] = []
        result.reserveCapacity(lines.count * 2)

        for (index, slice) in lines.enumerated() {
            if !slice.isEmpty {
                let line = String(slice)
                for segment in tokenizeLineSegments(line) {
                    result.append(segment)
                }
            }
            if index < lines.count - 1 {
                result.append((.plain, "\n"))
            }
        }
        return result
    }

    // MARK: - Internals

    private func highlightFallback(_ text: String, into result: NSMutableAttributedString) {
        let nsText = text as NSString
        let totalLength = nsText.length
        var loc = 0
        while loc < totalLength {
            let nl = nsText.range(of: "\n", options: .literal, range: NSRange(location: loc, length: totalLength - loc))
            let end = nl.location == NSNotFound ? totalLength : nl.location
            if end > loc {
                let lineRange = NSRange(location: loc, length: end - loc)
                var line = nsText.substring(with: lineRange)
                line.makeContiguousUTF8()
                line.utf8.withContiguousStorageIfAvailable { bytes in
                    let scan = LineScan.scan(bytes, start: 0, end: bytes.count)
                    applyLineAttributes(scan: scan, to: result, in: text, lineRange: lineRange)
                }
            }
            if nl.location == NSNotFound { break }
            loc = end + 1
        }
    }

    private func applyLineAttributes(
        scan: LineScan,
        to result: NSMutableAttributedString,
        in text: String,
        lineRange: NSRange
    ) {
        if let token = Self.fullLineToken(for: scan, in: text, lineRange: lineRange) {
            result.addAttribute(.foregroundColor, value: color(for: token), range: lineRange)
            if token == .sectionHeader {
                result.addAttribute(.font, value: italicFont, range: lineRange)
            }
            return
        }
        Self.forEachInlineMatch(for: scan, in: text, lineRange: lineRange) { token, range in
            result.addAttribute(.foregroundColor, value: color(for: token), range: range)
        }
    }

    private func tokenizeLineSegments(_ line: String) -> [(token: TokenType, str: String)] {
        var lineCopy = line
        lineCopy.makeContiguousUTF8()
        guard let scan = lineCopy.utf8.withContiguousStorageIfAvailable({ bytes in
            LineScan.scan(bytes, start: 0, end: bytes.count)
        }) else {
            return [(.plain, line)]
        }

        let length = scan.utf16Length
        if length == 0 { return [] }
        let fullRange = NSRange(location: 0, length: length)

        if let fullToken = Self.fullLineToken(for: scan, in: line, lineRange: fullRange) {
            return [(fullToken, line)]
        }

        var classes: [TokenType]?
        Self.forEachInlineMatch(for: scan, in: line, lineRange: fullRange) { token, range in
            guard range.location != NSNotFound, range.location + range.length <= length else { return }
            if classes == nil {
                classes = Array(repeating: .plain, count: length)
            }
            for i in range.location..<(range.location + range.length) {
                classes![i] = token
            }
        }

        guard let classes else {
            return [(.plain, line)]
        }

        let nsLine = line as NSString
        var segments: [(token: TokenType, str: String)] = []
        var i = 0
        while i < length {
            let t = classes[i]
            var j = i + 1
            while j < length, classes[j] == t { j += 1 }
            segments.append((t, nsLine.substring(with: NSRange(location: i, length: j - i))))
            i = j
        }
        return segments
    }

    private static func fullLineToken(for scan: LineScan, in text: String, lineRange: NSRange) -> TokenType? {
        // Line-level patterns (checked in order, first match wins for full-line coloring).
        //
        // A leading `#` NOT immediately followed by a cosmetic-marker character
        // (`@`, `?`, `%`, `$`, or a second `#`) is a comment, mirroring AdGuard's
        // `RuleFactory.isComment`.
        if scan.firstByte == UInt8(ascii: "!") {
            return .comment
        }
        if scan.firstByte == UInt8(ascii: "#"), !LineScan.isCosmeticMarkerSecondByte(scan.secondByte) {
            return .comment
        }
        if scan.firstByte == UInt8(ascii: "["), scan.byteCount >= 3,
           sectionHeaderRegex.firstMatch(in: text, options: [], range: lineRange) != nil {
            return .sectionHeader
        }
        if scan.hasScriptletMarker,
           scriptletRegex.firstMatch(in: text, options: [], range: lineRange) != nil {
            return .scriptlet
        }
        if scan.hasHTMLMarker,
           htmlFilteringRegex.firstMatch(in: text, options: [], range: lineRange) != nil {
            return .htmlFiltering
        }
        return nil
    }

    private static func forEachInlineMatch(
        for scan: LineScan,
        in text: String,
        lineRange: NSRange,
        body: (TokenType, NSRange) -> Void
    ) {
        // Inline patterns in declaration order (later patterns win on overlap).
        if scan.firstByte == UInt8(ascii: "@"), scan.secondByte == UInt8(ascii: "@") {
            body(.exception, NSRange(location: lineRange.location, length: 2))
        }
        if scan.hasHash {
            elementHidingRegex.enumerateMatches(in: text, options: [], range: lineRange) { match, _, _ in
                if let range = match?.range, range.location != NSNotFound {
                    body(.elementHiding, range)
                }
            }
        }
        if scan.firstByte == UInt8(ascii: "|"), scan.secondByte == UInt8(ascii: "|") {
            body(.urlBlocking, NSRange(location: lineRange.location, length: 2))
        }
        if scan.hasDollar {
            modifierRegex.enumerateMatches(in: text, options: [], range: lineRange) { match, _, _ in
                if let range = match?.range, range.location != NSNotFound {
                    body(.modifier, range)
                }
            }
        }
        if scan.hasColon, scan.hasOpenParen {
            extendedCSSRegex.enumerateMatches(in: text, options: [], range: lineRange) { match, _, _ in
                if let range = match?.range, range.location != NSNotFound {
                    body(.extendedCSS, range)
                }
            }
        }
        if scan.byteCount >= 2,
           scan.firstByte == UInt8(ascii: "/"),
           scan.lastByte == UInt8(ascii: "/"),
           let match = regexPatternRegex.firstMatch(in: text, options: [], range: lineRange),
           match.range.location != NSNotFound {
            body(.regexPattern, match.range)
        }
    }

    private func color(for token: TokenType) -> PlatformColor {
        switch token {
        case .plain:            return theme.defaultText
        case .comment:          return theme.comment
        case .sectionHeader:    return theme.sectionHeader
        case .elementHiding:    return theme.elementHiding
        case .urlBlocking:      return theme.urlBlocking
        case .exception:        return theme.exception
        case .modifier:         return theme.modifier
        case .extendedCSS:      return theme.extendedCSS
        case .scriptlet:        return theme.scriptlet
        case .htmlFiltering:    return theme.htmlFiltering
        case .regexPattern:     return theme.regexPattern
        }
    }
}