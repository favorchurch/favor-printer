import Foundation
import Testing
@testable import FavorPrinter

private let bundleID = "church.favor.printer.ios"
private let otaLink = "itms-services://?action=download-manifest&url=https://rsvp.favor.church/downloads/ipad/manifest.plist"
private let installedBuild = InstalledBuild(version: "0.2.0", build: "4")
private let metadataURL = URL(string: "https://rsvp.favor.church/downloads/ipad/update.json")!

private func feed(schema: Int = 1, channel: String = "ota", version: String = "0.3.0", build: String = "9", released: Bool = true) -> UpdateCheck.FetchResult {
    let object: [String: Any] = [
        "schemaVersion": schema, "bundleId": bundleID, "channel": channel, "version": version, "build": build,
        "released": released, "installURL": otaLink,
    ]
    return .reply(status: 200, body: try! JSONSerialization.data(withJSONObject: object))
}

private func encoded(_ request: RelayHeartbeatRequest) throws -> [String: Any] {
    try #require(try JSONSerialization.jsonObject(with: JSONEncoder().encode(request)) as? [String: Any])
}

private func request(_ status: RelayUpdateStatus?) -> RelayHeartbeatRequest {
    RelayHeartbeatRequest(
        printerIds: ["p1"], relayVersion: "1", spoolDepth: 0, probes: [], appVersion: "1", osVersion: "18", printerAttached: true,
        updateStatus: status
    )
}

struct RelayUpdateStatusEncodingTests {
    @Test func aHeartbeatWithoutAStatusOmitsTheObject() throws {
        let body = try encoded(request(nil))
        #expect(body["updateStatus"] == nil)
        #expect(body["printerIds"] as? [String] == ["p1"])
    }

    @Test func aFullStatusEncodesTheContractKeys() throws {
        let status = RelayUpdateStatus(
            channel: .preview, mechanism: .testflight, checkedAt: "2026-12-03T10:00:00Z", availableVersion: "0.4.0",
            outcome: .updateAvailable, error: nil
        )
        let object = try #require(try encoded(request(status))["updateStatus"] as? [String: Any])
        #expect(object["channel"] as? String == "preview")
        #expect(object["mechanism"] as? String == "testflight")
        #expect(object["checkedAt"] as? String == "2026-12-03T10:00:00Z")
        #expect(object["availableVersion"] as? String == "0.4.0")
        #expect(object["outcome"] as? String == "update_available")
        #expect(object["error"] == nil)
        #expect(Set(object.keys) == ["channel", "mechanism", "checkedAt", "availableVersion", "outcome"])
    }

    @Test func nilMembersAreOmittedNotNull() throws {
        let status = RelayUpdateStatus(mechanism: .ota, outcome: .failed, error: "network_error")
        let object = try #require(try encoded(request(status))["updateStatus"] as? [String: Any])
        #expect(Set(object.keys) == ["mechanism", "outcome", "error"])
        #expect(object["outcome"] as? String == "failed")
    }

    @Test func outcomesUseTheContractSpelling() throws {
        for (outcome, text) in [(RelayUpdateStatus.Outcome.upToDate, "up_to_date"), (.updateAvailable, "update_available"), (.failed, "failed")] {
            let object = try #require(try encoded(request(RelayUpdateStatus(outcome: outcome)))["updateStatus"] as? [String: Any])
            #expect(object["outcome"] as? String == text)
        }
    }
}

@MainActor
struct UpdateStatusReportingTests {
    private func checker(
        kind: DistributionKind = .ota, channel: RelayUpdateStatus.Channel? = .stable, url: URL? = metadataURL,
        reply: @escaping @Sendable () -> UpdateCheck.FetchResult
    ) -> UpdateChecker {
        UpdateChecker(
            installed: installedBuild, distribution: kind, expectedBundleID: bundleID, metadataURL: url, reportChannel: channel,
            fetch: { _ in reply() }, now: { Date(timeIntervalSince1970: 1_800_000_000) }
        )
    }

    @Test func aBuildThatHasNotCheckedReportsNothing() {
        #expect(checker { feed() }.lastReport == nil)
    }

    @Test func upToDateIsReportedWithoutAVersionOrError() async throws {
        let checker = checker { feed(build: "4") }
        await checker.checkIfDue(.foreground)
        let report = try #require(checker.lastReport)
        #expect(report.outcome == .upToDate)
        #expect(report.availableVersion == nil && report.error == nil)
        #expect(report.channel == .stable && report.mechanism == .ota)
        #expect(report.checkedAt == Date(timeIntervalSince1970: 1_800_000_000).formatted(.iso8601))
    }

    @Test func anUnreleasedFeedEntryIsUpToDate() async {
        let checker = checker { feed(released: false) }
        await checker.checkIfDue(.foreground)
        #expect(checker.lastReport?.outcome == .upToDate)
    }

    @Test func anAvailableUpdateReportsItsVersion() async throws {
        let checker = checker { feed() }
        await checker.checkIfDue(.foreground)
        let report = try #require(checker.lastReport)
        #expect(report.outcome == .updateAvailable)
        #expect(report.availableVersion == "0.3.0")
        #expect(report.error == nil)
    }

    @Test(arguments: [
        ("network_error", UpdateCheck.FetchResult.networkFailure),
        ("http_error", UpdateCheck.FetchResult.reply(status: 503, body: Data())),
        ("response_too_large", UpdateCheck.FetchResult.reply(status: 200, body: Data(count: UpdateCheck.maxBodyBytes + 1))),
        ("malformed_metadata", UpdateCheck.FetchResult.reply(status: 200, body: Data("not json".utf8))),
        ("unknown_schema", feed(schema: 3)),
    ])
    func eachFailureReportsItsFixedLabel(label: String, fetched: UpdateCheck.FetchResult) async throws {
        let checker = checker { fetched }
        await checker.checkIfDue(.foreground)
        let report = try #require(checker.lastReport)
        #expect(report.outcome == .failed)
        #expect(report.error == label)
        #expect(report.availableVersion == nil)
    }

    @Test func aFailureLabelNeverCarriesTheStatusCodeOrTheURL() async throws {
        let checker = checker { .reply(status: 418, body: Data()) }
        await checker.checkIfDue(.foreground)
        let error = try #require(checker.lastReport?.error)
        #expect(error == "http_error")
        #expect(!error.contains("418") && !error.contains("://") && !error.contains("favor.church"))
    }

    @Test func aLaterFailureReplacesAnEarlierSuccess() async throws {
        let replies = ReplyQueue([feed(), .networkFailure])
        let clock = TickingClock()
        let checker = UpdateChecker(
            installed: installedBuild, distribution: .ota, expectedBundleID: bundleID, metadataURL: metadataURL, reportChannel: .stable,
            fetch: { _ in replies.next() }, now: { clock.tick() }
        )
        await checker.checkIfDue(.foreground)
        #expect(checker.lastReport?.outcome == .updateAvailable)
        await checker.checkIfDue(.periodic)
        #expect(checker.lastReport?.outcome == .failed)
        #expect(checker.lastReport?.availableVersion == nil)
    }

    @Test func mechanismFollowsTheDistributionKind() async {
        let ota = checker(kind: .ota) { feed() }
        let testFlight = checker(kind: .testFlight) { feed(channel: "testflight") }
        await ota.checkIfDue(.foreground)
        await testFlight.checkIfDue(.foreground)
        #expect(ota.lastReport?.mechanism == .ota)
        #expect(testFlight.lastReport?.mechanism == .testflight)
    }

    @Test func theChannelIsSentOnlyWhenKnown() async {
        let known = checker(channel: .preview) { feed() }
        let unknown = checker(channel: nil) { feed() }
        await known.checkIfDue(.foreground)
        await unknown.checkIfDue(.foreground)
        #expect(known.lastReport?.channel == .preview)
        #expect(unknown.lastReport != nil && unknown.lastReport?.channel == nil)
    }

    @Test(arguments: [DistributionKind.development, .unknown])
    func developmentAndUnknownBuildsNeverReport(kind: DistributionKind) async {
        let checker = checker(kind: kind) { feed() }
        await checker.checkIfDue(.foreground)
        #expect(checker.lastReport == nil)
    }

    @Test func aCheckWithNoMetadataURLReportsNothing() async {
        let checker = checker(url: nil) { feed() }
        await checker.checkIfDue(.foreground)
        #expect(checker.lastReport == nil)
    }

    @Test func aFeedEntryForAnotherChannelClaimsNothing() async {
        let checker = checker { feed(channel: "testflight") }
        await checker.checkIfDue(.foreground)
        #expect(checker.lastReport == nil)
    }

    @Test func theChannelComesFromTheRSVPHost() throws {
        let production = try AppConfig(rsvpBaseURL: URL(string: "https://rsvp.favor.church")!, build: .release)
        let preview = try AppConfig(rsvpBaseURL: URL(string: "https://rsvp-preview.favor.church")!, build: .debug)
        let branch = try AppConfig(rsvpBaseURL: URL(string: "https://pr-9.rsvp-preview.favor.church")!, build: .debug)
        #expect(production.updateChannel == .stable)
        #expect(preview.updateChannel == .preview)
        #expect(branch.updateChannel == nil)
    }
}

struct HostLoopUpdateStatusTests {
    private func loop(_ status: (@Sendable () async -> RelayUpdateStatus?)?, relay: FakeRelay) throws -> HostLoop {
        HostLoop(
            relay: relay, transport: FakeUsbTransport(), spool: try HostSpool(directory: TempDirectory().url),
            identity: testIdentity, timing: fastTiming, updateStatus: status
        )
    }

    @Test func everyHeartbeatCarriesTheCurrentStatus() async throws {
        let relay = FakeRelay()
        let status = RelayUpdateStatus(channel: .stable, mechanism: .ota, checkedAt: "2026-12-03T10:00:00Z", outcome: .upToDate)
        let loop = try loop({ status }, relay: relay)
        _ = await loop.tick()
        _ = await loop.tick()
        let beats = await relay.heartbeats
        #expect(beats.count >= 2)
        #expect(beats.allSatisfy { $0.updateStatus == status })
    }

    @Test func aHeartbeatWithNoStatusOmitsIt() async throws {
        let relay = FakeRelay()
        let loop = try loop({ nil }, relay: relay)
        _ = await loop.tick()
        let first = try #require(await relay.heartbeats.first)
        #expect(first.updateStatus == nil)
        #expect(try encoded(first)["updateStatus"] == nil)
    }

    @Test func aLoopWithoutASourceSendsNone() async throws {
        let relay = FakeRelay()
        let loop = try loop(nil, relay: relay)
        _ = await loop.tick()
        #expect(await relay.heartbeats.first?.updateStatus == nil)
    }

    @Test func theStatusIsReadWhenEachBeatIsBuilt() async throws {
        let relay = FakeRelay()
        let source = StatusBox()
        let loop = try loop({ source.value }, relay: relay)
        _ = await loop.tick()
        source.value = RelayUpdateStatus(mechanism: .testflight, outcome: .failed, error: "network_error")
        _ = await loop.tick()
        let beats = await relay.heartbeats
        #expect(beats.first?.updateStatus == nil)
        #expect(beats.last?.updateStatus?.error == "network_error")
    }
}

private final class StatusBox: @unchecked Sendable {
    private let lock = NSLock()
    private var status: RelayUpdateStatus?
    var value: RelayUpdateStatus? {
        get { lock.withLock { status } }
        set { lock.withLock { status = newValue } }
    }
}

private final class ReplyQueue: @unchecked Sendable {
    private let lock = NSLock()
    private var replies: [UpdateCheck.FetchResult]
    init(_ replies: [UpdateCheck.FetchResult]) { self.replies = replies }
    func next() -> UpdateCheck.FetchResult { lock.withLock { replies.removeFirst() } }
}

/// A clock that moves a day on every read, so the periodic check is always due.
private final class TickingClock: @unchecked Sendable {
    private let lock = NSLock()
    private var current = Date(timeIntervalSince1970: 1_800_000_000)
    func tick() -> Date { lock.withLock { current = current.addingTimeInterval(86_400); return current } }
}
