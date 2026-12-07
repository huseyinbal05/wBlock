//
//  IncludeResolver.swift
//  wBlockCoreService
//
//  Fetches and recursively expands !#include and %include directives in filter list content.
//
//  Algorithm derived from AdGuard FiltersDownloader resolveInclude + validateUrl
//  (https://github.com/AdguardTeam/FiltersDownloader).
//
//  Key behaviors:
//  - Same-origin restriction: cross-origin includes return [] (PREP-03)
//  - Cycle detection: visited-URL Set<String> passed by value (PREP-04)
//  - Depth limit: maxDepth = 5; deeper chains return [] (PREP-04)
//  - Sub-list conditionals: ConditionalEvaluator.evaluate() runs before recursion (Pitfall 2)
//  - Failure policy: all error paths return [] — degraded-continue, never throw (Phase 5 SC3)
//  - Percent-encoded include paths preserve escaped filename characters.
//

import Foundation

/// Fetches sub-list content for `!#include` and `%include path%` directives and
/// recursively expands them. The second form is the EasyList template syntax
/// (e.g. RuAdList's `advblock.txt`); it takes the same path rules as `!#include`.
///
/// Each include line is resolved relative to the base URL of the containing file.
/// Safety guards:
/// - **Same-origin**: the sub-list URL must share scheme, host, and port with the base URL.
/// - Cycle detection: URL keys preserve case-sensitive paths and queries in a `Set<String>`
///   passed by value; re-visiting a URL in the same chain returns `[]`.
/// - **Depth limit**: chains deeper than `maxDepth` (5) are truncated and return `[]`.
///
/// All error paths (URL construction failure, cross-origin, cycle, HTTP error, decode error)
/// return an empty array — the caller's other lines are preserved (degraded-continue policy).
public actor IncludeResolver {

    /// Called when a sub-list fetch fails. Parameters: the sub-list URL that failed, and the
    /// HTTP status code (`nil` for network errors like timeout or DNS failure).
    public typealias FetchErrorHandler = @Sendable (URL, Int?) async -> Void

    private let urlSession: URLSession
    private let ownsURLSession: Bool
    private let onFetchError: FetchErrorHandler?

    /// Maximum recursion depth for nested `!#include` directives (PREP-04).
    public static let maxDepth = 5
    public static let maxIncludedFileBytes = 10 * 1024 * 1024
    public static let maxExpandedLines = 500_000
    public static let maxExpandedBytes = 50 * 1024 * 1024
    private static let maxConcurrentFetches = 4

    private struct ExpansionResult {
        let lines: [Substring]
        let bytes: Int
        let failed: Bool
    }

    private enum FetchOutcome: Sendable {
        case content(String)
        case httpError(Int)
        case networkError
    }

    private enum ParsedInclude {
        case invalid
        case depthExceeded(URL)
        case cycle
        case fetch(key: String, url: URL)
    }

    // MARK: - Initializer

    /// Creates an `IncludeResolver`.
    ///
    /// - Parameters:
    ///   - urlSession: Custom session for testing. When `nil` (default), a session
    ///     with a 15-second request timeout is created — shorter than the parent list's 30s
    ///     timeout to prevent timeout stacking across 5 recursion levels (Research Pitfall 4).
    ///   - onFetchError: Optional closure invoked when a sub-list fetch fails (HTTP error or
    ///     network error). Receives the failed URL and the HTTP status code (nil for network errors).
    ///     Default `nil` preserves all existing call-sites unchanged (OBSV-01).
    public init(urlSession: URLSession? = nil, onFetchError: FetchErrorHandler? = nil) {
        if let urlSession {
            self.urlSession = urlSession
            self.ownsURLSession = false
        } else {
            let config = URLSessionConfiguration.default
            config.timeoutIntervalForRequest = 15
            config.timeoutIntervalForResource = 60
            self.urlSession = URLSession(configuration: config)
            self.ownsURLSession = true
        }
        self.onFetchError = onFetchError
    }

    deinit {
        // Only tear down sessions we created. Callers that inject a shared
        // session keep ownership of its lifetime.
        if ownsURLSession {
            urlSession.invalidateAndCancel()
        }
    }

    // MARK: - Public API

    /// Expands all `!#include` lines found in `lines`, returning the fully expanded result.
    ///
    /// Non-include lines are appended verbatim. This is the primary entry point for
    /// `FilterPreprocessor` (plan 02).
    ///
    /// - Parameters:
    ///   - lines: Lines from the parent filter list (after `ConditionalEvaluator.evaluate`).
    ///   - baseURL: URL of the directory that contains the parent filter list.
    ///   - visited: Normalized URLs already in the current include chain (cycle guard).
    ///   - depth: Current recursion depth (0-based; 0 means called from the top-level list).
    /// - Returns: Lines with all `!#include` directives replaced by their expanded content.
    public func expandIncludes(
        in lines: [String],
        baseURL: URL,
        visited: Set<String>,
        depth: Int
    ) async -> [String] {
        await expandIncludes(
            in: lines.map { $0[...] },
            baseURL: baseURL,
            sourceURL: baseURL,
            visited: visited,
            depth: depth,
            maximumLines: Self.maxExpandedLines,
            maximumBytes: Self.maxExpandedBytes
        ).lines.map(String.init)
    }

    func expandIncludes(
        in lines: [Substring],
        baseURL: URL,
        visited: Set<String>,
        depth: Int
    ) async -> [Substring] {
        await expandIncludes(
            in: lines,
            baseURL: baseURL,
            sourceURL: baseURL,
            visited: visited,
            depth: depth,
            maximumLines: Self.maxExpandedLines,
            maximumBytes: Self.maxExpandedBytes
        ).lines
    }

    /// Resolves a single `!#include` line into the expanded lines from the referenced sub-list.
    ///
    /// Returns `[]` on any failure — same-origin violation, cycle, depth exceeded, network
    /// error, or decode error (degraded-continue policy).
    ///
    /// - Parameters:
    ///   - includeLine: The raw `!#include path/to/sub.txt` line (already trimmed).
    ///   - baseURL: URL of the directory containing the file with this include line.
    ///   - visited: URL keys already in the chain, built with `visitKey(for:)`.
    ///   - depth: Current recursion depth (guard against > `maxDepth`).
    /// - Returns: Expanded lines from the sub-list, or `[]` on any failure.
    public func resolve(
        includeLine: String,
        baseURL: URL,
        visited: Set<String>,
        depth: Int
    ) async -> [String] {
        await resolve(
            includeLine: includeLine,
            baseURL: baseURL,
            visited: visited,
            depth: depth,
            maximumLines: Self.maxExpandedLines,
            maximumBytes: Self.maxExpandedBytes
        ).lines.map(String.init)
    }

    private func expandIncludes(
        in lines: [Substring],
        baseURL: URL,
        sourceURL: URL,
        visited: Set<String>,
        depth: Int,
        maximumLines: Int,
        maximumBytes: Int
    ) async -> ExpansionResult {
        var regularLines = 0
        var regularBytes = 0
        var limitExceeded = false
        var includeSlots: [Int: ParsedInclude] = [:]
        var distinctTargets: [(key: String, url: URL)] = []
        var seenTargetKeys: Set<String> = []

        for (index, line) in lines.enumerated() {
            if regularLines >= maximumLines || regularBytes >= maximumBytes {
                limitExceeded = true
                break
            }
            if let rawPath = Self.includePathIfDirective(line) {
                guard let subURL = Self.resolveSublistURL(path: rawPath, relativeTo: baseURL),
                      Self.isSameOrigin(subURL, as: baseURL) else {
                    includeSlots[index] = .invalid
                    continue
                }
                guard depth < Self.maxDepth else {
                    includeSlots[index] = .depthExceeded(subURL)
                    continue
                }
                let normalizedKey = Self.visitKey(for: subURL)
                guard !visited.contains(normalizedKey) else {
                    includeSlots[index] = .cycle
                    continue
                }
                includeSlots[index] = .fetch(key: normalizedKey, url: subURL)
                if seenTargetKeys.insert(normalizedKey).inserted {
                    distinctTargets.append((key: normalizedKey, url: subURL))
                }
            } else {
                regularLines += 1
                regularBytes += line.utf8.count + 1
                if regularBytes > maximumBytes {
                    limitExceeded = true
                    break
                }
            }
        }

        // Fast path: no include directives at this level — avoid allocating a new array when within limits.
        if includeSlots.isEmpty {
            guard !limitExceeded, regularLines <= maximumLines, regularBytes <= maximumBytes else {
                await onFetchError?(sourceURL, nil)
                return ExpansionResult(lines: [], bytes: 0, failed: true)
            }
            return ExpansionResult(lines: lines, bytes: regularBytes, failed: false)
        }

        let fetchedByKey = await fetchDistinctSublists(distinctTargets)

        var result: [Substring] = []
        result.reserveCapacity(min(lines.count, maximumLines))
        var resultBytes = 0
        var hadError = false
        var expandedByKey: [String: ExpansionResult] = [:]

        for (index, line) in lines.enumerated() {
            if Task.isCancelled {
                return ExpansionResult(lines: [], bytes: 0, failed: true)
            }
            guard result.count < maximumLines, resultBytes < maximumBytes else {
                await onFetchError?(sourceURL, nil)
                return ExpansionResult(lines: [], bytes: 0, failed: true)
            }

            if let slot = includeSlots[index] {
                switch slot {
                case .invalid, .cycle:
                    continue
                case .depthExceeded(let subURL):
                    hadError = true
                    await onFetchError?(subURL, nil)
                    continue
                case .fetch(let key, let subURL):
                    if let cached = expandedByKey[key] {
                        let remainingLines = maximumLines - result.count
                        let remainingBytes = maximumBytes - resultBytes
                        if cached.lines.count <= remainingLines && cached.bytes <= remainingBytes {
                            result.append(contentsOf: cached.lines)
                            resultBytes += cached.bytes
                        } else {
                            hadError = true
                            await onFetchError?(subURL, nil)
                        }
                        continue
                    }

                    guard let outcome = fetchedByKey[key] else {
                        hadError = true
                        await onFetchError?(subURL, nil)
                        continue
                    }

                    switch outcome {
                    case .httpError(let statusCode):
                        hadError = true
                        await onFetchError?(subURL, statusCode)
                    case .networkError:
                        hadError = true
                        await onFetchError?(subURL, nil)
                    case .content(let content):
                        let evaluated = ConditionalEvaluator.evaluate(
                            lines: ConditionalEvaluator.splitLines(content)
                        )
                        var nextVisited = visited
                        nextVisited.insert(key)
                        let expanded = await expandIncludes(
                            in: evaluated,
                            baseURL: subURL.deletingLastPathComponent(),
                            sourceURL: subURL,
                            visited: nextVisited,
                            depth: depth + 1,
                            maximumLines: maximumLines - result.count,
                            maximumBytes: maximumBytes - resultBytes
                        )
                        result.append(contentsOf: expanded.lines)
                        resultBytes += expanded.bytes
                        if expanded.failed {
                            hadError = true
                        } else {
                            expandedByKey[key] = expanded
                        }
                    }
                }
            } else {
                let lineBytes = line.utf8.count + 1
                guard resultBytes + lineBytes <= maximumBytes else {
                    await onFetchError?(sourceURL, nil)
                    return ExpansionResult(lines: [], bytes: 0, failed: true)
                }
                result.append(line)
                resultBytes += lineBytes
            }
        }

        return ExpansionResult(lines: result, bytes: resultBytes, failed: hadError)
    }

    private func fetchDistinctSublists(
        _ targets: [(key: String, url: URL)]
    ) async -> [String: FetchOutcome] {
        guard !targets.isEmpty else { return [:] }
        var fetchedByKey: [String: FetchOutcome] = [:]
        fetchedByKey.reserveCapacity(targets.count)
        let session = self.urlSession
        let concurrency = min(Self.maxConcurrentFetches, targets.count)

        await withTaskGroup(of: (String, FetchOutcome).self) { group in
            var targetIndex = 0
            func enqueueNext() {
                guard !Task.isCancelled, targetIndex < targets.count else { return }
                let target = targets[targetIndex]
                targetIndex += 1
                group.addTask {
                    let outcome = await Self.fetchSublist(url: target.url, session: session)
                    return (target.key, outcome)
                }
            }

            for _ in 0..<concurrency {
                enqueueNext()
            }

            while let (key, outcome) = await group.next() {
                if Task.isCancelled {
                    group.cancelAll()
                    break
                }
                fetchedByKey[key] = outcome
                enqueueNext()
            }
        }
        return fetchedByKey
    }

    private func resolve(
        includeLine: String,
        baseURL: URL,
        visited: Set<String>,
        depth: Int,
        maximumLines: Int,
        maximumBytes: Int
    ) async -> ExpansionResult {
        guard let rawPath = Self.includePath(from: includeLine),
              let subURL = Self.resolveSublistURL(path: rawPath, relativeTo: baseURL),
              Self.isSameOrigin(subURL, as: baseURL) else {
            return ExpansionResult(lines: [], bytes: 0, failed: false)
        }

        guard depth < Self.maxDepth, maximumLines > 0, maximumBytes > 0 else {
            await onFetchError?(subURL, nil)
            return ExpansionResult(lines: [], bytes: 0, failed: true)
        }

        let normalizedKey = Self.visitKey(for: subURL)
        guard !visited.contains(normalizedKey) else {
            return ExpansionResult(lines: [], bytes: 0, failed: false)
        }
        var nextVisited = visited
        nextVisited.insert(normalizedKey)

        switch await Self.fetchSublist(url: subURL, session: urlSession) {
        case .httpError(let statusCode):
            await onFetchError?(subURL, statusCode)
            return ExpansionResult(lines: [], bytes: 0, failed: true)
        case .networkError:
            await onFetchError?(subURL, nil)
            return ExpansionResult(lines: [], bytes: 0, failed: true)
        case .content(let content):
            let evaluated = ConditionalEvaluator.evaluate(
                lines: ConditionalEvaluator.splitLines(content)
            )
            return await expandIncludes(
                in: evaluated,
                baseURL: subURL.deletingLastPathComponent(),
                sourceURL: subURL,
                visited: nextVisited,
                depth: depth + 1,
                maximumLines: maximumLines,
                maximumBytes: maximumBytes
            )
        }
    }

    private static func fetchSublist(url: URL, session: URLSession) async -> FetchOutcome {
        do {
            let (data, http) = try await loadBounded(
                URLRequest(url: url),
                session: session,
                maxBytes: maxIncludedFileBytes
            )
            guard http.statusCode == 200 else {
                return .httpError(http.statusCode)
            }
            guard let content = String(data: data, encoding: .utf8) else {
                return .httpError(http.statusCode)
            }
            return .content(content)
        } catch {
            return .networkError
        }
    }

    /// Zero-allocation include check: skips trimming unless the first non-whitespace byte is `!` or `%`.
    private static func includePathIfDirective(_ line: Substring) -> String? {
        guard let trimmed = ConditionalEvaluator.trimmedDirectiveCandidate(
            line,
            matchingFirstByte: { $0 == 0x21 || $0 == 0x25 }
        ) else {
            return nil
        }
        let utf8 = trimmed.utf8
        guard utf8.starts(with: "!#include".utf8) || utf8.starts(with: "%include ".utf8) else {
            return nil
        }
        return includePath(from: String(trimmed))
    }

    private enum BoundedFetchError: Error {
        case invalidResponse
        case sizeExceeded
    }

    private static func loadBounded(
        _ request: URLRequest,
        session: URLSession,
        maxBytes: Int
    ) async throws -> (Data, HTTPURLResponse) {
        let delegate = BoundedIncludeDelegate(maxBytes: maxBytes)
        let task = session.dataTask(with: request)
        task.delegate = delegate
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                delegate.start(task: task, continuation: continuation)
            }
        } onCancel: {
            delegate.cancel(task: task)
        }
    }

    private final class BoundedIncludeDelegate: NSObject, URLSessionDataDelegate, @unchecked Sendable {
        private let maxBytes: Int
        private let lock = NSLock()
        private var continuation: CheckedContinuation<(Data, HTTPURLResponse), Error>?
        private var response: HTTPURLResponse?
        private var buffer = Data()
        private var settled = false

        init(maxBytes: Int) { self.maxBytes = maxBytes }

        func start(task: URLSessionDataTask, continuation: CheckedContinuation<(Data, HTTPURLResponse), Error>) {
            lock.lock()
            if settled {
                lock.unlock()
                continuation.resume(throwing: CancellationError())
                return
            }
            self.continuation = continuation
            lock.unlock()
            task.resume()
        }

        func cancel(task: URLSessionDataTask) {
            task.cancel()
            finish(.failure(CancellationError()))
        }

        private func finish(_ result: Result<(Data, HTTPURLResponse), Error>) {
            lock.lock()
            guard !settled else { lock.unlock(); return }
            settled = true
            let cont = continuation
            continuation = nil
            lock.unlock()
            cont?.resume(with: result)
        }

        func urlSession(
            _ session: URLSession,
            dataTask: URLSessionDataTask,
            didReceive response: URLResponse,
            completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
        ) {
            guard let http = response as? HTTPURLResponse else {
                completionHandler(.cancel)
                finish(.failure(BoundedFetchError.invalidResponse))
                return
            }
            if http.expectedContentLength > Int64(maxBytes) {
                completionHandler(.cancel)
                finish(.failure(BoundedFetchError.sizeExceeded))
                return
            }
            lock.lock()
            self.response = http
            if http.expectedContentLength > 0 {
                buffer.reserveCapacity(min(Int(http.expectedContentLength), maxBytes))
            }
            lock.unlock()
            completionHandler(.allow)
        }

        func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
            lock.lock()
            if settled { lock.unlock(); return }
            if buffer.count + data.count > maxBytes {
                buffer.removeAll(keepingCapacity: false)
                lock.unlock()
                dataTask.cancel()
                finish(.failure(BoundedFetchError.sizeExceeded))
                return
            }
            buffer.append(data)
            lock.unlock()
        }

        func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
            if let error { finish(.failure(error)); return }
            lock.lock()
            let http = response
            let data = buffer
            buffer = Data()
            lock.unlock()
            guard let http else { finish(.failure(BoundedFetchError.invalidResponse)); return }
            finish(.success((data, http)))
        }
    }

    // MARK: - Path resolution

    /// Returns the include path from an `!#include path` or `%include path%` line,
    /// or `nil` when the line is not an include directive.
    ///
    /// EasyList template aliases such as `%include easylist:foo.txt%` name a
    /// repository the list does not point at, so they are not includes we can fetch.
    public static func includePath(from line: String) -> String? {
        if line.hasPrefix("!#include") {
            return String(line.dropFirst("!#include".count)).trimmingCharacters(in: .whitespaces)
        }
        guard line.hasPrefix("%include "), line.hasSuffix("%") else { return nil }
        let path = line.dropFirst("%include ".count).dropLast().trimmingCharacters(in: .whitespaces)
        guard !path.contains(":") || path.hasPrefix("https://") else { return nil }
        return path
    }

    /// Resolves an `!#include` path against the parent list's directory URL.
    ///
    /// Encode raw spaces and Unicode without decoding existing escapes into URL delimiters.
    public static func resolveSublistURL(path rawPath: String, relativeTo baseURL: URL) -> URL? {
        let trimmed = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let allowed = CharacterSet.urlFragmentAllowed.union(CharacterSet(charactersIn: "%#[]"))
        guard let encoded = trimmed.addingPercentEncoding(withAllowedCharacters: allowed) else { return nil }
        return URL(string: encoded, relativeTo: baseURL)?.absoluteURL
    }

    static func visitKey(for url: URL) -> String {
        guard var components = URLComponents(url: url, resolvingAgainstBaseURL: true) else {
            return url.absoluteString
        }
        components.scheme = components.scheme?.lowercased()
        components.host = components.host?.lowercased()
        components.fragment = nil
        return components.string ?? url.absoluteString
    }

    // MARK: - Private helpers

    /// Hosts that serve the same GitHub content; wBlock itself falls back between
    /// them, so a list served from one may include files addressed on the other.
    private static let githubContentHosts: Set<String> = ["raw.githubusercontent.com", "cdn.jsdelivr.net"]

    private static func githubRepositoryRevision(_ url: URL) -> String? {
        let parts = url.path.split(separator: "/").map(String.init)
        if url.host?.lowercased() == "raw.githubusercontent.com" {
            guard parts.count >= 3 else { return nil }
            let ref: String
            if parts[2] == "refs" {
                guard parts.count >= 5, parts[3] == "heads" || parts[3] == "tags" else { return nil }
                ref = parts[4]
            } else { ref = parts[2] }
            return "\(parts[0].lowercased())/\(parts[1].lowercased())@\(ref)"
        }
        guard parts.count >= 3, parts[0] == "gh" else { return nil }
        let repository = parts[2].split(separator: "@", omittingEmptySubsequences: false)
        guard repository.count == 2, !repository[0].isEmpty, !repository[1].isEmpty else { return nil }
        return "\(parts[1].lowercased())/\(repository[0].lowercased())@\(repository[1])"
    }

    /// Cross-host GitHub includes must stay within the same repository and revision.
    ///
    /// Nil host == nil host is treated as same-origin (covers the `file://` edge case).
    /// HTTP and HTTPS origins use their scheme default when no port is specified.
    static func isSameOrigin(_ url: URL, as base: URL) -> Bool {
        // Scheme must be present and equal (case-insensitive)
        guard let urlScheme = url.scheme?.lowercased(),
              let baseScheme = base.scheme?.lowercased(),
              urlScheme == baseScheme else {
            return false
        }

        // Host comparison (lowercased); nil == nil is same-origin
        let urlHost = url.host?.lowercased()
        let baseHost = base.host?.lowercased()
        if let urlHost, let baseHost, urlHost != baseHost,
           Self.githubContentHosts.contains(urlHost), Self.githubContentHosts.contains(baseHost) {
            return urlScheme == "https" && (url.port ?? 443) == 443 && (base.port ?? 443) == 443
                && url.user == nil && base.user == nil
                && githubRepositoryRevision(url) != nil
                && githubRepositoryRevision(url) == githubRepositoryRevision(base)
        }
        guard urlHost == baseHost else {
            return false
        }

        let defaultPort = urlScheme == "https" ? 443 : urlScheme == "http" ? 80 : nil
        guard (url.port ?? defaultPort) == (base.port ?? defaultPort) else {
            return false
        }

        return true
    }
}
