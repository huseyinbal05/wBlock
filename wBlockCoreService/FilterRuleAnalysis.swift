import Foundation
internal import WBEngine

/// Per-line classification of a filter list for the rules viewer (#675).
///
/// Every line gets one kind. Comments and headers are never rules. A rule is
/// a duplicate when the same rule identity appeared earlier, either in a list
/// that compiles before this one or earlier in the same list; the first copy
/// keeps its own kind. Remaining rules are parsed with the converter: a parse
/// failure is unsupported, an advanced rule needs wBlock Scripts, a
/// `$removeparam` rule the DNR generator can express is counted on its own
/// because Safari caps those separately, and the rest compile into Safari's
/// native content blocker format.
public enum FilterRuleKind: String, CaseIterable, Sendable {
    case comment
    /// Blocks and exceptions Safari applies to requests.
    case network
    /// Plain CSS hiding rules Safari applies.
    case elementHiding
    case advanced
    case removeParam
    case unsupported
    case duplicate
}

/// List text handled as UTF-8 bytes. Lists run to hundreds of thousands of
/// lines, and Character-based splitting, trimming and searching took most of
/// an update. Results match the Character-based calls they replace.
enum RuleText {
    enum EmptyLines {
        /// `split(whereSeparator: \.isNewline)`
        case omitted
        /// `split(omittingEmptySubsequences: false, whereSeparator: \.isNewline)`
        case kept
        /// `components(separatedBy: .newlines)`, where CRLF holds an empty line.
        case keptPerScalar
    }

    /// The lines of `text`, split exactly as the call named by `emptyLines`, up to `limit`.
    static func forEachLine(
        _ text: String, emptyLines: EmptyLines = .omitted, limit: Int = .max, _ body: (Substring) throws -> Void
    ) rethrows {
        guard limit > 0 else { return }
        let keepingEmpty = emptyLines != .omitted
        var emitted = 0
        var text = text
        text.makeContiguousUTF8()
        let utf8 = text.utf8
        func line(_ from: Int, _ to: Int) -> Substring {
            text[utf8.index(utf8.startIndex, offsetBy: from)..<utf8.index(utf8.startIndex, offsetBy: to)]
        }
        let scanned: Void? = try utf8.withContiguousStorageIfAvailable { bytes in
            var start = 0
            var index = 0
            while index < bytes.count {
                let byte = bytes[index]
                let width: Int
                if byte == 0x0D, emptyLines == .kept, index + 1 < bytes.count, bytes[index + 1] == 0x0A {
                    width = 2
                } else if byte >= 0x0A && byte <= 0x0D {
                    width = 1
                } else if byte == 0xC2, index + 1 < bytes.count, bytes[index + 1] == 0x85 {
                    width = 2
                } else if byte == 0xE2, index + 2 < bytes.count, bytes[index + 1] == 0x80,
                          bytes[index + 2] == 0xA8 || bytes[index + 2] == 0xA9 {
                    width = 3
                } else {
                    index += 1
                    continue
                }
                if keepingEmpty || index > start {
                    try body(line(start, index))
                    emitted += 1
                    if emitted == limit { return }
                }
                index += width
                start = index
            }
            if keepingEmpty || bytes.count > start { try body(line(start, bytes.count)) }
        }
        guard scanned == nil else { return }
        let pieces: [Substring]
        switch emptyLines {
        case .omitted: pieces = text.split(whereSeparator: \.isNewline)
        case .kept: pieces = text.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline)
        case .keptPerScalar: pieces = text.components(separatedBy: .newlines).map { $0[...] }
        }
        for piece in pieces.prefix(limit) { try body(piece) }
    }

    static func lines(_ text: String, emptyLines: EmptyLines = .omitted, limit: Int = .max) -> [Substring] {
        var lines: [Substring] = []
        forEachLine(text, emptyLines: emptyLines, limit: limit) { lines.append($0) }
        return lines
    }

    /// Iterates lines matching `String.enumerateLines` semantics without per-line
    /// `String` allocation until the caller materializes one.
    static func enumerateLines(_ text: String, _ body: (Substring, inout Bool) -> Void) {
        var text = text
        text.makeContiguousUTF8()
        let utf8 = text.utf8
        func line(_ from: Int, _ to: Int) -> Substring {
            text[utf8.index(utf8.startIndex, offsetBy: from)..<utf8.index(utf8.startIndex, offsetBy: to)]
        }
        let scanned: Void? = utf8.withContiguousStorageIfAvailable { bytes in
            var start = 0
            var index = 0
            var stop = false
            while index < bytes.count {
                let byte = bytes[index]
                let width: Int
                if byte == 0x0D, index + 1 < bytes.count, bytes[index + 1] == 0x0A {
                    width = 2
                } else if byte == 0x0A || byte == 0x0D {
                    width = 1
                } else if byte == 0xC2, index + 1 < bytes.count, bytes[index + 1] == 0x85 {
                    width = 2
                } else if byte == 0xE2, index + 2 < bytes.count, bytes[index + 1] == 0x80,
                          bytes[index + 2] == 0xA8 || bytes[index + 2] == 0xA9 {
                    width = 3
                } else {
                    index += 1
                    continue
                }
                body(line(start, index), &stop)
                if stop { return }
                index += width
                start = index
            }
            if bytes.count > start {
                body(line(start, bytes.count), &stop)
            }
        }
        guard scanned == nil else { return }
        withoutActuallyEscaping(body) { body in
            text.enumerateLines { raw, shouldStop in
                body(raw[...], &shouldStop)
            }
        }
    }

    /// `trimmingCharacters(in: .whitespaces)`, or `.whitespacesAndNewlines`.
    static func trimmed(_ text: String, newlines: Bool = false) -> Substring {
        trimmed(text[...], newlines: newlines)
    }

    static func trimmed(_ text: Substring, newlines: Bool = false) -> Substring {
        let utf8 = text.utf8
        func isSpace(_ byte: UInt8) -> Bool {
            byte == 0x20 || byte == 0x09 || (newlines && byte >= 0x0A && byte <= 0x0D)
        }
        var start = utf8.startIndex
        var end = utf8.endIndex
        while start < end, isSpace(utf8[start]) { utf8.formIndex(after: &start) }
        while start < end, isSpace(utf8[utf8.index(before: end)]) { utf8.formIndex(before: &end) }
        // Other whitespace is never ASCII.
        if start < end, utf8[start] >= 0x80 || utf8[utf8.index(before: end)] >= 0x80 {
            return text[start..<end].trimmingCharacters(in: newlines ? .whitespacesAndNewlines : .whitespaces)[...]
        }
        return text[start..<end]
    }

    static func contains<S: StringProtocol>(_ text: S, _ needle: String) -> Bool where S.SubSequence == Substring {
        range(of: needle, in: text) != nil
    }

    /// The first byte-for-byte occurrence of `needle`.
    static func range<S: StringProtocol>(of needle: String, in text: S) -> Range<String.Index>? where S.SubSequence == Substring {
        let utf8 = text.utf8
        let offset: Int?? = utf8.withContiguousStorageIfAvailable { haystack in
            var needle = needle
            return needle.withUTF8 { needle -> Int? in
                guard needle.count > 0 else { return 0 }
                guard haystack.count >= needle.count, let base = haystack.baseAddress,
                      let found = memmem(base, haystack.count, needle.baseAddress, needle.count)
                else { return nil }
                return base.distance(to: found.assumingMemoryBound(to: UInt8.self))
            }
        }
        let start: String.Index
        if let offset {
            guard let offset else { return nil }
            start = utf8.index(utf8.startIndex, offsetBy: offset)
        } else {
            guard let found = utf8.indices.first(where: { utf8[$0...].starts(with: needle.utf8) }) else { return nil }
            start = found
        }
        return start..<utf8.index(start, offsetBy: needle.utf8.count)
    }

    /// Whether `text` holds `needle`, ignoring ASCII case. `needle` is lowercase ASCII.
    static func containsIgnoringASCIICase<S: StringProtocol>(_ text: S, _ needle: StaticString) -> Bool {
        let target = UnsafeBufferPointer(start: needle.utf8Start, count: needle.utf8CodeUnitCount)
        func search(_ bytes: UnsafeBufferPointer<UInt8>) -> Bool {
            guard bytes.count >= target.count else { return target.isEmpty }
            var start = 0
            while start <= bytes.count - target.count {
                var matched = 0
                while matched < target.count {
                    let byte = bytes[start + matched]
                    guard (byte >= 0x41 && byte <= 0x5A ? byte | 0x20 : byte) == target[matched] else { break }
                    matched += 1
                }
                if matched == target.count { return true }
                start += 1
            }
            return false
        }
        if let found = text.utf8.withContiguousStorageIfAvailable(search) { return found }
        return Array(text.utf8).withUnsafeBufferPointer(search)
    }

    /// `lowercased()`, without allocating when nothing changes case.
    static func lowercased(_ text: Substring) -> String {
        var hasUpper = false
        for byte in text.utf8 {
            if byte >= 0x80 { return text.lowercased() }
            if byte >= 0x41 && byte <= 0x5A { hasUpper = true }
        }
        guard hasUpper else { return String(text) }
        return String(decoding: text.utf8.map { $0 >= 0x41 && $0 <= 0x5A ? $0 | 0x20 : $0 }, as: UTF8.self)
    }

    static func needsLowercasing(_ text: Substring) -> Bool {
        text.utf8.contains { $0 >= 0x80 || ($0 >= 0x41 && $0 <= 0x5A) }
    }

    /// Non-overlapping byte-for-byte occurrences of `needle` in `data`.
    static func count(of needle: String, in data: Data) -> Int {
        var needle = needle
        return needle.withUTF8 { needle in
            data.withUnsafeBytes { haystack in
                guard let base = haystack.baseAddress, needle.count > 0 else { return 0 }
                var count = 0
                var offset = 0
                while let found = memmem(base + offset, haystack.count - offset, needle.baseAddress, needle.count) {
                    count += 1
                    offset = base.distance(to: UnsafeRawPointer(found)) + needle.count
                }
                return count
            }
        }
    }
}

/// Applied rules by kind, counted from the files Safari and wBlock Scripts
/// load (#978). Network rules are the Safari total less element hiding.
public struct AppliedRuleCounts: Sendable, Equatable {
    /// `css-display-none` rules across the content blockers.
    public var elementHiding: Int { elementHidingByTarget.values.reduce(0, +) }
    /// `css-display-none` rules per content blocker bundle identifier.
    public let elementHidingByTarget: [String: Int]
    /// Scriptlets, scripts, and extended CSS that wBlock Scripts applies.
    public let scripts: Int
    /// URL parameter and redirect rules, capped at `RemoveParamDNRRuleGenerator.maxGeneratedRules`.
    public let urlParameters: Int

    public static func load(targets: [ContentBlockerTargetInfo], groupIdentifier: String) -> AppliedRuleCounts {
        let container = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: groupIdentifier)
        var elementHidingByTarget: [String: Int] = [:]
        var scripts = 0
        for target in targets {
            if let url = container?.appendingPathComponent(target.rulesFilename),
               let data = try? Data(contentsOf: url, options: .alwaysMapped) {
                // A quote inside a selector is escaped, so this only matches action types.
                elementHidingByTarget[target.bundleIdentifier] = RuleText.count(of: "\"css-display-none\"", in: data)
            }
            if let advanced = ContentBlockerIncrementalCache.loadCachedAdvancedRules(
                targetRulesFilename: target.rulesFilename, groupIdentifier: groupIdentifier, containerURL: container
            ) {
                // Only \n ends a rule here; scriptlet arguments may hold other line breaks.
                scripts += advanced.split(separator: "\n").filter { !RuleText.trimmed($0, newlines: true).isEmpty }.count
            }
        }
        let urlParameters = RemoveParamDNRRuleGenerator.savedRulesCount(containerURL: container)
        return AppliedRuleCounts(elementHidingByTarget: elementHidingByTarget, scripts: scripts, urlParameters: urlParameters)
    }
}

/// 128 bits standing for a rule identity in sets that span whole lists, which
/// would otherwise keep a string per rule. Seeded per process; never persist it.
struct RuleFingerprint: Hashable {
    private let first: Int
    private let second: Int

    init(_ identity: String) {
        var identity = identity
        identity.makeContiguousUTF8()
        self = identity.utf8.withContiguousStorageIfAvailable { RuleFingerprint(utf8: $0) }
            ?? Array(identity.utf8).withUnsafeBufferPointer { RuleFingerprint(utf8: $0) }
    }

    init(utf8 bytes: UnsafeBufferPointer<UInt8>) {
        let raw = UnsafeRawBufferPointer(bytes)
        var hasher = Hasher()
        hasher.combine(bytes: raw)
        first = hasher.finalize()
        hasher = Hasher()
        hasher.combine(bytes.count)
        hasher.combine(bytes: raw)
        second = hasher.finalize()
    }

    /// Computes the fingerprint of `FilterRuleAnalysis.ruleIdentity(raw)` without
    /// allocating a `String` for ASCII rules.
    init(ruleIdentityOf raw: Substring) {
        if let result = raw.utf8.withContiguousStorageIfAvailable({ Self.fromContiguousUTF8($0, raw: raw) }) {
            self = result
            return
        }
        self.init(FilterRuleAnalysis.ruleIdentity(raw))
    }

    private static func fromContiguousUTF8(_ bytes: UnsafeBufferPointer<UInt8>, raw: Substring) -> RuleFingerprint {
        var start = 0
        var end = bytes.count
        while start < end, isASCIISpaceOrNewline(bytes[start]) { start += 1 }
        while end > start, isASCIISpaceOrNewline(bytes[end - 1]) { end -= 1 }
        if start < end, bytes[start] >= 0x80 || bytes[end - 1] >= 0x80 {
            return RuleFingerprint(FilterRuleAnalysis.ruleIdentity(raw))
        }
        let trimmed = UnsafeBufferPointer(rebasing: bytes[start..<end])
        let lowerRange = lowercaseRange(in: trimmed)
        guard !lowerRange.isEmpty else {
            return RuleFingerprint(utf8: trimmed)
        }
        var hasUpperASCII = false
        for idx in lowerRange {
            let byte = trimmed[idx]
            if byte >= 0x80 {
                return RuleFingerprint(FilterRuleAnalysis.ruleIdentity(raw))
            }
            if byte >= 0x41 && byte <= 0x5A {
                hasUpperASCII = true
            }
        }
        guard hasUpperASCII else {
            return RuleFingerprint(utf8: trimmed)
        }
        return withUnsafeTemporaryAllocation(of: UInt8.self, capacity: trimmed.count) { buffer in
            buffer.initialize(fromContentsOf: trimmed)
            for idx in lowerRange {
                let byte = buffer[idx]
                if byte >= 0x41 && byte <= 0x5A {
                    buffer[idx] = byte | 0x20
                }
            }
            return RuleFingerprint(utf8: UnsafeBufferPointer(buffer))
        }
    }

    private static func isASCIISpaceOrNewline(_ byte: UInt8) -> Bool {
        byte == 0x20 || byte == 0x09 || (byte >= 0x0A && byte <= 0x0D)
    }

    private static func lowercaseRange(in bytes: UnsafeBufferPointer<UInt8>) -> Range<Int> {
        guard !bytes.isEmpty else { return 0..<0 }
        if let marker = firstIndex(of: UInt8(ascii: "#"), in: bytes),
           FilterRuleAnalysis.isCosmeticMarker(in: bytes, at: marker) {
            for idx in 0..<marker where bytes[idx] == UInt8(ascii: "/") {
                return 0..<0
            }
            return 0..<marker
        }
        let isException = bytes.count >= 2 && bytes[0] == UInt8(ascii: "@") && bytes[1] == UInt8(ascii: "@")
        let bodyStart = isException ? 2 : 0
        let dollar = firstIndex(of: UInt8(ascii: "$"), in: bytes, from: bodyStart) ?? bytes.count
        if bodyStart < dollar, bytes[bodyStart] == UInt8(ascii: "/") {
            return 0..<0
        }
        if dollar < bytes.count, hasMatchCaseOption(in: bytes, afterDollar: dollar) {
            return 0..<0
        }
        return bodyStart..<dollar
    }

    private static func firstIndex(of target: UInt8, in bytes: UnsafeBufferPointer<UInt8>, from start: Int = 0) -> Int? {
        var idx = start
        while idx < bytes.count {
            if bytes[idx] == target { return idx }
            idx += 1
        }
        return nil
    }

    private static func hasMatchCaseOption(in bytes: UnsafeBufferPointer<UInt8>, afterDollar dollar: Int) -> Bool {
        let needle = "match-case".utf8
        var idx = dollar + 1
        while idx < bytes.count {
            var optEnd = idx
            while optEnd < bytes.count, bytes[optEnd] != UInt8(ascii: ",") { optEnd += 1 }
            if optEnd - idx == needle.count {
                var matched = true
                var offset = 0
                for target in needle {
                    if bytes[idx + offset] != target { matched = false; break }
                    offset += 1
                }
                if matched { return true }
            }
            idx = optEnd + 1
        }
        return false
    }
}

public struct FilterRuleAnalysis: Sendable {
    public struct Line: Sendable {
        public let text: String
        public let kind: FilterRuleKind
    }

    public let lines: [Line]
    public let counts: [FilterRuleKind: Int]

    public init(lines: [Line]) {
        self.lines = lines
        var counts: [FilterRuleKind: Int] = [:]
        for line in lines { counts[line.kind, default: 0] += 1 }
        self.counts = counts
    }

    init(lines: [Line], counts: [FilterRuleKind: Int]) {
        self.lines = lines
        self.counts = counts
    }

    public func count(of kind: FilterRuleKind) -> Int { counts[kind] ?? 0 }

    /// Trimmed rule lines from `earlier`, matching the rule-identity
    /// normalisation used by conversion-time deduplication.
    public static func ruleSet(
        from earlier: String,
        isCancelled: @escaping () -> Bool = { false }
    ) -> Set<String> {
        var seen = Set<String>()
        do {
            try RuleText.forEachLine(earlier) { line in
                if isCancelled() { throw CancellationError() }
                let trimmed = RuleText.trimmed(line, newlines: true)
                if isRuleLine(trimmed) { seen.insert(ruleIdentity(trimmed)) }
            }
        } catch {
            return []
        }
        return seen
    }

    /// Fold only case-insensitive syntax. Selector bodies, option values,
    /// regular expressions and match-case URL patterns keep their spelling.
    public static func ruleIdentity(_ raw: String) -> String {
        ruleIdentity(raw[...])
    }

    private static let cosmeticMarkers = ["##", "#@#", "#?#", "#@?#", "#$#", "#@$#", "#%#", "#@%#", "#$?#", "#@$?#"]

    static func isCosmeticMarker(in bytes: UnsafeBufferPointer<UInt8>, at index: Int) -> Bool {
        guard index + 1 < bytes.count, bytes[index] == UInt8(ascii: "#") else { return false }
        let next = bytes[index + 1]
        if next == UInt8(ascii: "#") { return true }
        if next == UInt8(ascii: "@") {
            guard index + 2 < bytes.count else { return false }
            let third = bytes[index + 2]
            if third == UInt8(ascii: "#") { return true }
            if third == UInt8(ascii: "?") || third == UInt8(ascii: "%") {
                return index + 3 < bytes.count && bytes[index + 3] == UInt8(ascii: "#")
            }
            if third == UInt8(ascii: "$") {
                guard index + 3 < bytes.count else { return false }
                if bytes[index + 3] == UInt8(ascii: "#") { return true }
                return index + 4 < bytes.count && bytes[index + 3] == UInt8(ascii: "?") && bytes[index + 4] == UInt8(ascii: "#")
            }
            return false
        }
        if next == UInt8(ascii: "?") || next == UInt8(ascii: "%") {
            return index + 2 < bytes.count && bytes[index + 2] == UInt8(ascii: "#")
        }
        if next == UInt8(ascii: "$") {
            guard index + 2 < bytes.count else { return false }
            if bytes[index + 2] == UInt8(ascii: "#") { return true }
            return index + 3 < bytes.count && bytes[index + 2] == UInt8(ascii: "?") && bytes[index + 3] == UInt8(ascii: "#")
        }
        return false
    }

    static func ruleIdentity(_ raw: Substring) -> String {
        let rule = RuleText.trimmed(raw, newlines: true)
        let bytes = rule.utf8
        if let marker = bytes.firstIndex(of: UInt8(ascii: "#")),
           cosmeticMarkers.contains(where: { rule.utf8[marker...].starts(with: $0.utf8) }) {
            let domains = rule[..<marker]
            return domains.utf8.contains(UInt8(ascii: "/")) ? String(rule) : RuleText.lowercased(domains) + rule[marker...]
        }
        let isException = bytes.starts(with: "@@".utf8)
        let body = isException ? rule[bytes.index(bytes.startIndex, offsetBy: 2)...] : rule
        let dollar = body.utf8.firstIndex(of: UInt8(ascii: "$")) ?? body.endIndex
        let pattern = body[..<dollar]
        // Regex escapes such as \\D and \\d have different meanings.
        guard RuleText.needsLowercasing(pattern), pattern.utf8.first != UInt8(ascii: "/"),
              !body[dollar...].utf8.dropFirst().split(separator: UInt8(ascii: ",")).contains(where: {
                  $0.elementsEqual("match-case".utf8)
              })
        else { return String(rule) }
        return (isException ? "@@" : "") + RuleText.lowercased(pattern) + body[dollar...]
    }

    public static func isRuleLine<S: StringProtocol>(_ trimmed: S) -> Bool {
        let utf8 = trimmed.utf8
        guard let first = utf8.first, first != UInt8(ascii: "!"), first != UInt8(ascii: "[") else { return false }
        // "# comment" lines in hosts-style lists, but not "##selector" rules.
        if first == UInt8(ascii: "#") {
            let second = utf8.dropFirst().first
            if second == nil || second == UInt8(ascii: " ") { return false }
        }
        return true
    }

    /// Classifies `content`. `seen` carries rules from lists that compile
    /// earlier; it is extended with this list's rules as they are visited.
    public static func analyze(
        content: String,
        seenInEarlierLists: Set<String> = [],
        isCancelled: @escaping () -> Bool = { false }
    ) -> FilterRuleAnalysis {
        let estimatedLines = max(16, content.utf8.count / 40)
        var seen = Set<RuleFingerprint>(minimumCapacity: seenInEarlierLists.count + estimatedLines)
        for rule in seenInEarlierLists {
            seen.insert(RuleFingerprint(ruleIdentityOf: rule[...]))
        }
        var lines: [Line] = []
        lines.reserveCapacity(estimatedLines)
        var counts: [FilterRuleKind: Int] = [:]
        var stop = false
        var removeParamVocabulary: RemoveParamDNRRuleGenerator.NameVocabulary?
        var pendingIndices: [Int] = []
        pendingIndices.reserveCapacity(estimatedLines)
        var pendingBytes: [UInt8] = []
        pendingBytes.reserveCapacity(content.utf8.count)

        RuleText.enumerateLines(content) { raw, shouldStop in
            if isCancelled() { stop = true; shouldStop = true; return }
            let rawText = String(raw)
            let trimmed = RuleText.trimmed(raw, newlines: true)
            guard isRuleLine(trimmed) else {
                lines.append(Line(text: rawText, kind: .comment))
                counts[.comment, default: 0] += 1
                return
            }
            guard seen.insert(RuleFingerprint(ruleIdentityOf: trimmed)).inserted else {
                lines.append(Line(text: rawText, kind: .duplicate))
                counts[.duplicate, default: 0] += 1
                return
            }
            if trimmed.utf8.contains(UInt8(ascii: "$")),
               RuleText.containsIgnoringASCIICase(trimmed, "removeparam") || RuleText.contains(trimmed, "uritransform") {
                let vocabulary = removeParamVocabulary ?? {
                    let built = RemoveParamDNRRuleGenerator.NameVocabulary(rulesText: content)
                    removeParamVocabulary = built
                    return built
                }()
                if let supported = RemoveParamDNRRuleGenerator.supportsRule(String(trimmed), vocabulary: vocabulary) {
                    let kind: FilterRuleKind = supported ? .removeParam : .unsupported
                    lines.append(Line(text: rawText, kind: kind))
                    counts[kind, default: 0] += 1
                    return
                }
            }
            pendingIndices.append(lines.count)
            lines.append(Line(text: rawText, kind: .unsupported))
            pendingBytes.append(contentsOf: trimmed.utf8)
            pendingBytes.append(0x0A)
        }

        if stop || isCancelled() { return FilterRuleAnalysis(lines: []) }
        if !pendingIndices.isEmpty {
            let classified = pendingBytes.withUnsafeBufferPointer { WBEngine.classifyLines(utf8: $0) }
            if isCancelled() { return FilterRuleAnalysis(lines: []) }
            if let classified {
                let count = min(pendingIndices.count, classified.count)
                for offset in 0..<count {
                    let index = pendingIndices[offset]
                    let kind = ruleKind(from: classified[offset])
                    lines[index] = Line(text: lines[index].text, kind: kind)
                    counts[kind, default: 0] += 1
                }
                if count < pendingIndices.count {
                    counts[.unsupported, default: 0] += pendingIndices.count - count
                }
            } else {
                counts[.unsupported, default: 0] += pendingIndices.count
            }
        }
        return FilterRuleAnalysis(lines: lines, counts: counts)
    }

    private static func ruleKind(from kind: WBEngine.LineKind) -> FilterRuleKind {
        switch kind {
        case .ignored: return .comment
        case .network: return .network
        case .elementHiding: return .elementHiding
        case .advanced: return .advanced
        case .unsupported: return .unsupported
        }
    }
}
