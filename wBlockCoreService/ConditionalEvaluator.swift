//
//  ConditionalEvaluator.swift
//  wBlockCoreService
//
//  Evaluates !#if / !#else / !#endif conditional blocks in filter list content.
//
//  Algorithm derived from AdGuard FiltersDownloader resolveConditions +
//  resolveExpression (https://github.com/AdguardTeam/FiltersDownloader).
//

import Foundation

/// Evaluates `!#if` / `!#else` / `!#endif` conditional blocks in filter list lines.
///
/// Input is a slice of filter list lines (already split by newline).
/// Output is the subset of lines that apply for the current platform.
/// Directive lines (`!#if`, `!#else`, `!#endif`) are never present in the output.
/// Nesting is supported. Malformed blocks are treated as no-ops (block excluded, orphaned
/// directives skipped silently).
///
/// The expression language supports:
/// - `||`  OR  (lowest precedence)
/// - `&&`  AND
/// - `!`   NOT (unary prefix)
/// - `(…)` Parentheses (highest precedence)
/// - Identifiers — looked up via `PlatformConstants.value(for:)`
///
/// Unknown identifiers return `false` (PREP-08). The literal tokens `true` and `false`
/// are also recognised by `PlatformConstants`.
public enum ConditionalEvaluator {

    /// Processes filter list lines and returns only the lines that should be
    /// included for the current platform.
    ///
    /// - Parameter lines: Raw filter list lines (may include `!#if` / `!#else` / `!#endif`)
    /// - Returns: Lines with conditional blocks resolved; all directive lines removed.
    ///            Non-directive lines are preserved verbatim (not trimmed or modified).
    public static func evaluate(lines: [String]) -> [String] {
        resolveConditions(lines)
    }

    static func evaluate(lines: [Substring]) -> [Substring] {
        resolveConditions(lines)
    }

    /// Splits `text` on every `CharacterSet.newlines` scalar individually, matching
    /// `components(separatedBy: .newlines)` (so `\r\n` yields an empty line between `\r` and `\n`).
    static func splitLines(_ text: String) -> [Substring] {
        var text = text
        text.makeContiguousUTF8()
        let utf8 = text.utf8
        let result: [Substring]? = utf8.withContiguousStorageIfAvailable { bytes in
            var lines: [Substring] = []
            lines.reserveCapacity(max(16, bytes.count / 48))
            var lineStartOffset = 0
            var lineStartIndex = utf8.startIndex
            var index = 0
            while index < bytes.count {
                let byte = bytes[index]
                let width: Int
                if byte >= 0x0A && byte <= 0x0D {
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
                let lineEndIndex = utf8.index(lineStartIndex, offsetBy: index - lineStartOffset)
                lines.append(text[lineStartIndex..<lineEndIndex])
                index += width
                lineStartOffset = index
                lineStartIndex = utf8.index(lineEndIndex, offsetBy: width)
            }
            lines.append(text[lineStartIndex..<utf8.endIndex])
            return lines
        }
        return result ?? text.components(separatedBy: .newlines).map { $0[...] }
    }

    // MARK: - Block processor

    private enum Directive {
        case ifExpr(Substring)
        case elseDirective
        case endif
        case none
    }

    private struct Frame {
        let startIndex: Int
        let resultStartCount: Int
        let parentActive: Bool
        let conditionMet: Bool
        var inElse: Bool
    }

    private static func resolveConditions<S: StringProtocol>(_ lines: [S]) -> [S] where S.SubSequence == Substring {
        var result: [S] = []
        result.reserveCapacity(lines.count)
        var stack: [Frame] = []
        var isActive = true

        func process(from startIndex: Int, skipping unmatched: Set<Int>) {
            isActive = true
            for i in startIndex..<lines.count {
                if !unmatched.isEmpty && unmatched.contains(i) { continue }

                switch parseDirective(lines[i][...]) {
                case .ifExpr(let expr):
                    let met = isActive ? evaluateConditionExpression(expr) : false
                    stack.append(Frame(
                        startIndex: i,
                        resultStartCount: result.count,
                        parentActive: isActive,
                        conditionMet: met,
                        inElse: false
                    ))
                    isActive = isActive && met
                case .elseDirective:
                    if !stack.isEmpty && !stack[stack.count - 1].inElse {
                        stack[stack.count - 1].inElse = true
                        let top = stack[stack.count - 1]
                        isActive = top.parentActive && !top.conditionMet
                    }
                case .endif:
                    if !stack.isEmpty {
                        stack.removeLast()
                        isActive = stack.last.map { $0.parentActive && ($0.inElse ? !$0.conditionMet : $0.conditionMet) } ?? true
                    }
                case .none:
                    if isActive {
                        result.append(lines[i])
                    }
                }
            }
        }

        process(from: 0, skipping: [])

        // Any frames still on the stack at EOF are unmatched !#if directives.
        // Replaying once from the earliest unmatched !#if while skipping those
        // directive lines matches the recursive evaluator in O(N) total time.
        if !stack.isEmpty {
            let resumeFrom = stack[0].startIndex + 1
            let resultStart = stack[0].resultStartCount
            let unmatched = Set(stack.map(\.startIndex))
            result.removeSubrange(resultStart...)
            stack.removeAll(keepingCapacity: true)
            process(from: resumeFrom, skipping: unmatched)
        }

        return result
    }

    /// Trims leading and trailing whitespace only when the first non-whitespace
    /// byte satisfies `matchingFirstByte` (or is non-ASCII, falling back to
    /// Foundation whitespace trimming). Returns `nil` with zero allocations otherwise.
    static func trimmedDirectiveCandidate(
        _ line: Substring,
        matchingFirstByte: (UInt8) -> Bool
    ) -> Substring? {
        let utf8 = line.utf8
        var start = utf8.startIndex
        var end = utf8.endIndex

        @inline(__always)
        func isASCIIWhitespace(_ byte: UInt8) -> Bool {
            byte == 0x20 || byte == 0x09 || (byte >= 0x0A && byte <= 0x0D)
        }

        while start < end, isASCIIWhitespace(utf8[start]) {
            utf8.formIndex(after: &start)
        }
        guard start < end else { return nil }

        let first = utf8[start]
        if first < 0x80 {
            guard matchingFirstByte(first) else { return nil }
            while end > start {
                let prev = utf8.index(before: end)
                if isASCIIWhitespace(utf8[prev]) {
                    end = prev
                } else {
                    break
                }
            }
            if utf8[utf8.index(before: end)] >= 0x80 {
                return line[start..<end].trimmingCharacters(in: .whitespacesAndNewlines)[...]
            }
            return line[start..<end]
        }

        return line.trimmingCharacters(in: .whitespacesAndNewlines)[...]
    }

    /// Classifies a directive line with zero heap allocations on the common
    /// non-directive path by checking the first non-whitespace UTF-8 byte.
    private static func parseDirective(_ line: Substring) -> Directive {
        guard let trimmed = trimmedDirectiveCandidate(line, matchingFirstByte: { $0 == 0x21 }) else {
            return .none
        }
        guard trimmed.utf8.dropFirst().first == 0x23 else { return .none }
        return classifyTrimmed(trimmed)
    }

    private static func classifyTrimmed(_ trimmed: Substring) -> Directive {
        if trimmed == "!#if" {
            return .ifExpr("")
        }
        if trimmed.hasPrefix("!#if ") {
            return .ifExpr(trimmed.dropFirst(5))
        }
        if trimmed.hasPrefix("!#else") {
            return .elseDirective
        }
        if trimmed.hasPrefix("!#endif") {
            return .endif
        }
        return .none
    }

    // MARK: - Expression evaluator

    /// Evaluates the expression slice extracted after `!#if `.
    private static func evaluateConditionExpression(_ rawExpr: Substring) -> Bool {
        let expression = String(rawExpr).trimmingCharacters(in: .whitespaces)
        guard !expression.isEmpty else { return false }
        return evaluateExpression(expression)
    }

    /// Recursively evaluates a boolean expression.
    ///
    /// Precedence (lowest to highest): `||`, `&&`, `!`, parentheses.
    /// Parentheses are resolved first by substituting the innermost group, then recursing.
    private static func evaluateExpression(_ raw: String) -> Bool {
        let expr = raw.trimmingCharacters(in: .whitespaces)
        guard !expr.isEmpty else { return false }

        // Step 1: Resolve innermost parenthesized group first (highest precedence)
        if let openIdx = expr.lastIndex(of: "("),
           let afterOpen = expr.index(openIdx, offsetBy: 1, limitedBy: expr.endIndex),
           let closeIdx = expr[afterOpen...].firstIndex(of: ")") {
            let inner = String(expr[afterOpen..<closeIdx])
            let innerResult = evaluateExpression(inner)
            let before = expr[..<openIdx]
            let after = expr[expr.index(after: closeIdx)...]
            let rebuilt = before + (innerResult ? "true" : "false") + after
            return evaluateExpression(String(rebuilt))
        }

        // Step 2: OR has lowest precedence — split on first occurrence
        if let orRange = expr.range(of: "||") {
            let left = String(expr[..<orRange.lowerBound]).trimmingCharacters(in: .whitespaces)
            let right = String(expr[orRange.upperBound...]).trimmingCharacters(in: .whitespaces)
            return evaluateExpression(left) || evaluateExpression(right)
        }

        // Step 3: AND
        if let andRange = expr.range(of: "&&") {
            let left = String(expr[..<andRange.lowerBound]).trimmingCharacters(in: .whitespaces)
            let right = String(expr[andRange.upperBound...]).trimmingCharacters(in: .whitespaces)
            return evaluateExpression(left) && evaluateExpression(right)
        }

        // Step 4: NOT — only recognised at position 0
        if expr.hasPrefix("!") {
            let operand = String(expr.dropFirst()).trimmingCharacters(in: .whitespaces)
            return !evaluateExpression(operand)
        }

        // Step 5: Base case — constant lookup (PREP-08: unknown name → false)
        return PlatformConstants.value(for: expr)
    }
}
