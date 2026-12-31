import Foundation
import UniformTypeIdentifiers
import os.log
#if os(macOS)
import Security
#endif

public final class ContentBlockerRequestHandler: NSObject, NSExtensionRequestHandling {
    // Keep mirrored constants in sync with GroupIdentifier, BlockingPauseStore,
    // ContentBlockerService.inertContentBlockerRulesJSON, and ContentBlockerTargetManager.
    private static let baseGroupIdentifier = "group.skula.wBlock"
    private static let contentBlockingPauseMask = (1 << 0) | (1 << 2) // .filters | .elementZapper
    private static let inertRulesData = Data("""
    [
      {
        "trigger": { "url-filter": "^https?://wblock-pause-never-match[.]invalid/" },
        "action": { "type": "ignore-previous-rules" }
      }
    ]
    """.utf8)

    public func beginRequest(with context: NSExtensionContext) {
        let bundleIdentifier = Bundle.main.bundleIdentifier ?? "Unknown"
        guard let rulesFilename = Self.rulesFilename(for: bundleIdentifier) else {
            os_log(.fault, "Could not find rules filename for bundleIdentifier '%{public}@'.", bundleIdentifier)
            Self.completeWithInertRules(context, reason: "missing target info")
            return
        }

        let groupIdentifier = Self.resolvedGroupIdentifier()
        if Self.isContentBlockingPaused(groupIdentifier: groupIdentifier) {
            Self.completeWithInertRules(context, reason: "blocking is paused")
            return
        }

        guard let appGroupURL = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: groupIdentifier) else {
            os_log(.error, "Failed to access App Group container.")
            let error = NSError(domain: "skula.wBlock", code: 1001, userInfo: [NSLocalizedDescriptionKey: "Failed to access App Group container."])
            context.cancelRequest(withError: error)
            return
        }

        let sharedFileURL = appGroupURL.appendingPathComponent(rulesFilename)
        let rulesURL: URL
        if FileManager.default.fileExists(atPath: sharedFileURL.path) {
            rulesURL = sharedFileURL
        } else if let bundledFallbackURL = Bundle.main.url(forResource: "blockerList", withExtension: "json") {
            rulesURL = bundledFallbackURL
        } else {
            os_log(.error, "Bundled blockerList.json not found for %{public}@.", rulesFilename)
            Self.completeWithInertRules(context, reason: "missing files")
            return
        }

        guard let attachment = NSItemProvider(contentsOf: rulesURL) else {
            os_log(.error, "Failed to create attachment from URL: %@", rulesURL.path)
            Self.completeWithInertRules(context, reason: "attachment failure")
            return
        }

        let item = NSExtensionItem()
        item.attachments = [attachment]
        context.completeRequest(returningItems: [item])
    }

    private static func completeWithInertRules(_ context: NSExtensionContext, reason: String) {
        os_log(.info, "Loading inert content blocker rules: %{public}@", reason)
        let item = NSExtensionItem()
        item.attachments = [NSItemProvider(item: inertRulesData as NSData, typeIdentifier: UTType.json.identifier)]
        context.completeRequest(returningItems: [item])
    }

    // Mirrors BlockingPauseStore.isContentBlockingPaused(groupIdentifier:).
    private static func isContentBlockingPaused(groupIdentifier: String) -> Bool {
        guard let defaults = UserDefaults(suiteName: groupIdentifier) else { return false }
        if defaults.double(forKey: "contentBlockingResumingUntil") > Date().timeIntervalSince1970 {
            return false
        }
        if let rawValue = defaults.object(forKey: "blockingPausedComponents") as? NSNumber {
            return (rawValue.intValue & contentBlockingPauseMask) == contentBlockingPauseMask
        }
        return defaults.bool(forKey: "isBlockingPaused")
    }

    // Mirrors ContentBlockerTargetManager targets.
    private static func rulesFilename(for bundleIdentifier: String) -> String? {
        #if os(iOS)
        switch bundleIdentifier {
        case "skula.wBlock.wBlock-Ads-iOS": return "rules_ads_ios.json"
        case "skula.wBlock.wBlock-Privacy-iOS": return "rules_privacy_ios.json"
        case "skula.wBlock.wBlock-Security-iOS": return "rules_security_annoyances_ios.json"
        case "skula.wBlock.wBlock-Foreign-iOS": return "rules_foreign_experimental_ios.json"
        case "skula.wBlock.wBlock-Custom-iOS": return "rules_custom_ios.json"
        default: return nil
        }
        #else
        switch bundleIdentifier {
        case "skula.wBlock.wBlock-Ads": return "rules_ads_macos.json"
        case "skula.wBlock.wBlock-Privacy": return "rules_privacy_macos.json"
        case "skula.wBlock.wBlock-Security": return "rules_security_annoyances_macos.json"
        case "skula.wBlock.wBlock-Foreign": return "rules_foreign_experimental_macos.json"
        case "skula.wBlock.wBlock-Custom": return "rules_custom_macos.json"
        default: return nil
        }
        #endif
    }

    // Mirrors GroupIdentifier macOS team-prefix resolution for direct-distributed builds.
    private static func resolvedGroupIdentifier() -> String {
        #if os(macOS)
        if let task = SecTaskCreateFromSelf(kCFAllocatorDefault),
           let groups = SecTaskCopyValueForEntitlement(task, "com.apple.security.application-groups" as CFString, nil) as? [String],
           let teamGroup = groups.first(where: { $0.hasSuffix(".\(baseGroupIdentifier)") }) {
            return teamGroup
        }
        if let prefix = Bundle.main.infoDictionary?["AppIdentifierPrefix"] as? String,
           !prefix.isEmpty,
           !prefix.contains("$(") {
            return prefix.hasSuffix(".") ? "\(prefix)\(baseGroupIdentifier)" : "\(prefix).\(baseGroupIdentifier)"
        }
        #endif
        return baseGroupIdentifier
    }
}
