// Known ER8411 (UN) V1 firmware releases and their multi-WAN / failover items, for `firmware check`.
//
// Source: the project's research report "Tuning the ER8411 for fast, clean failover", section
// "Known bugs, and which firmware fixes them" (its firmware table), and the items it quotes elsewhere
// (1.4.1 fix 22). The quotes are TP-Link's release-note words as the report gives them; each entry
// links the release note the report cites. Fields the report does not give are left out rather than
// guessed: no date is recorded unless the report states one.
//
// To add a release: append an entry in version order, quote the release note's own words in
// `fixes`, and link the note.

export interface FirmwareRelease {
  /** Dotted version, for example "1.4.1". */
  version: string;
  /** Build string, when the release note gives one ("20260708"). */
  build?: string;
  /** Release date, YYYY-MM-DD, only when the source states it. */
  date?: string;
  /** Not a general release (a beta or forum pre-release). Never offered as an upgrade target. */
  prerelease?: boolean;
  /** Multi-WAN, failover and online-detection items, quoted. Empty when the note has none. */
  fixes: string[];
  /** Upgrade notes: downgrade limits, required steps. */
  notes: string[];
  /** Once installed, older firmware cannot be installed again. */
  noDowngrade?: boolean;
  /** When installed, the next upgrade must go to this version first. */
  mustUpgradeTo?: string;
  /** The release note, or the best source the report cites. */
  url?: string;
}

export const FIRMWARE_RELEASES: FirmwareRelease[] = [
  {
    version: "1.3.1",
    date: "2025-05-27",
    fixes: ["Optimized the time to enable the backup link.", "Optimized the time to dial up the WAN link."],
    notes: [],
    url: "https://static.tp-link.com/upload/firmware/2025/202505/20250527/ER8411_V1_1.3.1_Release%20Note.pdf",
  },
  {
    version: "1.3.2",
    fixes: [],
    notes: ["Not in the research table. The GPL source this CLI's endpoint catalog comes from is this version (https://github.com/kelemvor4/er8411)."],
  },
  {
    version: "1.3.3",
    fixes: [],
    notes: ["No failover items.", "1.3.3 is irreversible.", "1.3.3/1.3.4 must go to 1.3.6."],
    noDowngrade: true,
    mustUpgradeTo: "1.3.6",
    url: "https://static.tp-link.com/upload/firmware/2025/202510/20251022/ER8411(UN)_V1.0_1.3.3_Release%20Note.pdf",
  },
  {
    version: "1.3.4",
    fixes: [],
    notes: ["No failover items.", "1.3.3/1.3.4 must go to 1.3.6."],
    mustUpgradeTo: "1.3.6",
  },
  {
    version: "1.3.5",
    fixes: [],
    notes: ["No failover items.", "1.3.3 and 1.3.5 cannot go straight between each other (research report)."],
  },
  {
    version: "1.3.6",
    fixes: [],
    notes: ["No failover items."],
  },
  {
    version: "1.4.0",
    prerelease: true,
    fixes: ['35 fixes including "WAN failover" and "policy routing", per a forum summary.'],
    notes: ["Pre-release; the full text was not read."],
    url: "https://community.tp-link.com/en/home/forum/topic/865798",
  },
  {
    version: "1.4.1",
    build: "20260708",
    fixes: [
      "Optimized Load Balancing configuration.",
      "Fix 8: traceroute through the backup WAN with Link Backup.",
      "Fix 9: IPv6 dial-up affecting IPv4 online detection.",
      'Fix 17: HTTPS failures "after multiple WAN failovers".',
      'Fix 22: "some logs could be lost while Link Backup was enabled".',
      "Fix 28: PPPoE failing to reconnect.",
      "Fix 29: Policy Routing not applying to some traffic.",
    ],
    notes: ["Cannot be downgraded."],
    noDowngrade: true,
    url: "https://static.tp-link.com/upload/firmware/2026/202607/20260723/Release%20Note%20ER8411(UN)_v1.0_1.4.1%20Build%2020260708.pdf",
  },
  {
    version: "1.4.10",
    fixes: ["Fixed an issue where the online detection feature did not work properly in certain scenarios."],
    notes: ["1.4.10 and 1.4.11 carry the same build string, so the build does not tell them apart."],
  },
  {
    version: "1.4.11",
    fixes: ["Fixed an issue where the online detection feature did not work properly in certain scenarios."],
    notes: ["The newest release the research report found.", "1.4.10 and 1.4.11 carry the same build string, so the build does not tell them apart."],
    url: "https://static.tp-link.com/upload/firmware/2026/202611/20261103/ER8411(UN)_V1_1.4.11_Release%20Note.pdf",
  },
];

/** The release the report names as the first one to treat as safe for Link Backup (its inference). */
export const FIRST_SAFE_FOR_LINK_BACKUP = "1.4.1";

/** Known gaps no release in the table fixes, quoted from the research report. */
export const UNFIXED_GAPS: string[] = [
  'Standalone mode has no documented "Always Link Primary" failback; no release note from 1.3.1 to 1.4.11 adds it.',
  "Standalone mode has no setting for the online-detection interval (switchover is documented at about 30-60 s).",
];
