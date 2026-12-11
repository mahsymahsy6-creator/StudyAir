import assert from "node:assert";
import { createRequire } from "node:module";
import { format, addDays, parseISO } from "date-fns";

const require = createRequire(import.meta.url);

// Mock react-native + localStorage for Node simulation
const memStorage = new Map();
globalThis.localStorage = {
  getItem: (k) => (memStorage.has(k) ? memStorage.get(k) : null),
  setItem: (k, v) => memStorage.set(k, String(v)),
  removeItem: (k) => memStorage.delete(k),
  clear: () => memStorage.clear(),
};

const Module = require("node:module");
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "react-native") {
    return {
      Platform: { OS: "web" },
      StyleSheet: { create: (styles) => styles },
    };
  }
  return originalLoad(request, parent, isMain);
};

const { buildSchedule, extractBusyBlocksFromTimetable } = require("./dist-test/engine/schedulerEngine.js");
const { parseIndonesianDateHint } = require("./dist-test/engine/dateHintParser.js");
const { calculateNextClassDeadline } = require("./dist-test/engine/deadlineEngine.js");
const { getDayItems } = require("./dist-test/lib/daySchedule.js");
const { getExamState } = require("./dist-test/lib/examEngine.js");
const { calculateStreak } = require("./dist-test/lib/studyStreakEngine.js");
const { calculateDaysLeft, formatLocaleDate, parseLocalMidnight } = require("./dist-test/lib/dateUtils.js");
const { generateQuickSetupBellTimes, validateBellSchedule } = require("./dist-test/lib/periodUtils.js");
const { THEMES, applyTheme, getActiveTheme } = require("./dist-test/theme.js");

// Seeded PRNG for reproducible 1,000-use simulation
let seed = 20261211;
function rand() {
  seed = (seed * 1664525 + 1013904223) % 4294967296;
  return seed / 4294967296;
}
function randInt(min, max) {
  return Math.floor(rand() * (max - min + 1)) + min;
}
function pick(arr) {
  return arr[Math.floor(rand() * arr.length)];
}

const PERSONAS = [
  "SMP Kelas 7 (Jadwal 8 JP + Jumat Pendek)",
  "SMA Pejuang SNBP (Jadwal 10 JP + Padat Ulangan)",
  "Siswa Aktif OSIS/Ekskul (Banyak Hari Libur & Override)",
  "Siswa Sering Lupa (Overdue Tasks + Streak Freeze)",
  "Power User (Ganti Tema + Edit Jam Bel + Duplikat)",
  "Edge Case Explorer (Kosong / Tahun Baru / Blok Panjang)",
];

const SUBJECT_NAMES = [
  "Matematika", "Bahasa Indonesia", "Bahasa Inggris", "Fisika",
  "Kimia", "Biologi", "Sejarah", "Informatika", "PJOK", "Seni Budaya",
];

const DATE_HINTS = [
  "PR Matematika Hal 12 dikumpul besok",
  "Tugas Fisika dikumpul hari Jumat",
  "Latihan soal kimia 3 hari lagi",
  "Rangkuman sejarah hari ini",
  "Laporan praktikum biologi deadline Senin",
  "Catatan bahasa inggris 15 Desember",
  "Tugas Informatika kelas depan",
  "Proyek P5 tanpa tenggat",
];

const BASE_DATES = [
  "2026-12-11", // Friday
  "2026-12-14", // Monday
  "2026-12-30", // Year boundary
  "2026-11-18", // Mid-week
  "2026-12-13", // Sunday
];

const bugsFound = [];
function recordBug(useIndex, persona, area, message, context = {}) {
  bugsFound.push({ useIndex, persona, area, message, context });
}

function toMinutes(hhmm) {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
}

console.log("==========================================================");
console.log("   STUDYAIR CONSUMER SIMULATION: 1,000 MULTI-USER RUNS");
console.log("==========================================================\n");

const TOTAL_USES = 1000;
let passedUses = 0;

for (let i = 1; i <= TOTAL_USES; i++) {
  const persona = PERSONAS[(i - 1) % PERSONAS.length];
  const baseDateStr = pick(BASE_DATES);
  const baseDate = parseISO(baseDateStr);
  let useFailed = false;

  try {
    // 1. Theme switching stress
    const themeKeys = Object.keys(THEMES);
    const chosenTheme = pick(themeKeys);
    applyTheme(chosenTheme);
    if (getActiveTheme().id !== chosenTheme) {
      recordBug(i, persona, "Theme", `applyTheme(${chosenTheme}) did not stick`);
      useFailed = true;
    }

    // 2. Subjects setup
    const subjectCount = persona.includes("Edge Case") && i % 12 === 0 ? 0 : randInt(3, 8);
    const subjects = Array.from({ length: subjectCount }, (_, idx) => ({
      id: `sub-${idx}`,
      name: SUBJECT_NAMES[idx % SUBJECT_NAMES.length],
      title: SUBJECT_NAMES[idx % SUBJECT_NAMES.length],
      color: "#1CB0F6",
      examDate: rand() > 0.5 ? format(addDays(baseDate, randInt(-2, 14)), "yyyy-MM-dd") : undefined,
    }));

    // 3. Bell times & 10 JP + Friday short schedule
    const periodCount = persona.includes("10 JP") ? 10 : randInt(6, 10);
    let periodTimes = generateQuickSetupBellTimes({ numPeriods: periodCount });
    if (rand() > 0.4) {
      // Add Friday shorter periods
      periodTimes = [
        ...periodTimes,
        { periodNumber: 1, start: "07:00", end: "07:35", weekday: 5 },
        { periodNumber: 2, start: "07:35", end: "08:10", weekday: 5 },
      ];
    }
    const bellValidation = validateBellSchedule(periodTimes.filter((p) => !p.weekday));
    if (!bellValidation.isValid) {
      recordBug(i, persona, "PeriodUtils", `Generated bell times failed validation: ${JSON.stringify(bellValidation.errors)}`);
      useFailed = true;
    }

    // 4. Timetable entries (including breaks, events, occasional duplicates)
    const timetableEntries = [];
    if (subjects.length > 0) {
      for (let wd = 1; wd <= 5; wd++) {
        const dailyMax = wd === 5 ? Math.min(6, periodCount) : periodCount;
        for (let p = 1; p <= dailyMax; p++) {
          if (rand() > 0.2) {
            const sub = pick(subjects);
            timetableEntries.push({
              id: `te-${wd}-${p}`,
              subjectId: sub.id,
              weekday: wd,
              periodNumber: p,
              kind: "class",
            });
          }
        }
      }
      // Inject occasional duplicate for Power User
      if (persona.includes("Power User") && timetableEntries.length > 0) {
        timetableEntries.push({
          ...timetableEntries[0],
          id: `te-dup-${i}`,
        });
      }
    }

    // 5. DaysOff & Overrides
    const daysOff = [];
    if (persona.includes("OSIS") || rand() > 0.7) {
      daysOff.push({
        date: format(addDays(baseDate, randInt(0, 3)), "yyyy-MM-dd"),
        reason: "Hari Libur Sekolah",
      });
    }
    const overrides = [];
    if (rand() > 0.8 && subjects.length > 0) {
      overrides.push({
        id: `ov-${i}`,
        date: baseDateStr,
        action: "cancel",
        periodNumber: 1,
      });
    }

    // 6. Test getDayItems() consistency
    const checkDate = addDays(baseDate, randInt(0, 6));
    const daySchedule = getDayItems(checkDate, {
      timetableEntries,
      periodTimes,
      subjects,
      daysOff,
      overrides,
      activeWeekPattern: "A",
    });
    if (!daySchedule || !Array.isArray(daySchedule.items)) {
      recordBug(i, persona, "DaySchedule", "getDayItems returned invalid structure");
      useFailed = true;
    }

    // 7. Task creation & Indonesian date-hint NLP
    const taskCount = persona.includes("Edge Case") && i % 12 === 0 ? 0 : randInt(1, 8);
    const tasks = [];
    for (let tIdx = 0; tIdx < taskCount; tIdx++) {
      const hintText = pick(DATE_HINTS);
      const parsed = parseIndonesianDateHint(hintText, baseDate);
      const sub = subjects.length > 0 ? pick(subjects) : null;

      let deadlineDate = format(addDays(baseDate, randInt(0, 7)), "yyyy-MM-dd");
      if (parsed && parsed.dateStr) {
        deadlineDate = parsed.dateStr;
      } else if (sub && rand() > 0.5) {
        const nextClass = calculateNextClassDeadline(
          sub.id,
          baseDate,
          timetableEntries,
          { daysOff, overrides }
        );
        if (nextClass && nextClass.deadlineDate) deadlineDate = nextClass.deadlineDate;
      }

      // Overdue injection
      if (persona.includes("Sering Lupa") && tIdx === 0) {
        deadlineDate = format(addDays(baseDate, -randInt(1, 5)), "yyyy-MM-dd");
      }

      const daysLeftInfo = calculateDaysLeft(deadlineDate, baseDate);
      if (Number.isNaN(daysLeftInfo.daysLeft)) {
        recordBug(i, persona, "DateUtils", `NaN daysLeft for deadlineDate=${deadlineDate}`);
        useFailed = true;
      }

      tasks.push({
        id: `task-${i}-${tIdx}`,
        subjectId: sub ? sub.id : "general",
        title: hintText,
        deadlineDate,
        estimatedMinutes: pick([15, 25, 30, 45, 60, 90]),
        status: rand() > 0.85 ? "COMPLETED" : "PENDING",
        priority: pick(["HIGH", "MEDIUM", "LOW"]),
        createdAt: baseDate.toISOString(),
        completedAt: undefined,
      });
    }

    // 8. Run buildSchedule()
    const startWindow = "15:00";
    const endWindow = rand() > 0.3 ? "21:30" : "18:00";
    const allowOverdue = persona.includes("Sering Lupa") || persona.includes("SNBP");
    const busyBlocks = extractBusyBlocksFromTimetable({
      startDate: baseDateStr,
      endDate: format(addDays(baseDate, 13), "yyyy-MM-dd"),
      timetableEntries,
      periodTimes,
      daysOff,
      overrides,
    });

    const schedResult = buildSchedule({
      tasks,
      busyBlocks,
      prefs: {
        preferredStart: startWindow,
        preferredEnd: endWindow,
        maxDailyStudyMinutes: randInt(60, 240),
        maxBlockMinutes: pick([25, 30, 45]),
        minBreakMinutes: 10,
      },
      referenceDate: baseDateStr,
      daysAhead: 14,
      allowOverdue,
    });

    // Verify no overlapping blocks with busyBlocks or other study blocks
    const busyByDate = new Map();
    for (const b of busyBlocks) {
      if (!busyByDate.has(b.date)) busyByDate.set(b.date, []);
      busyByDate.get(b.date).push({ sMin: toMinutes(b.startTime), eMin: toMinutes(b.endTime), b });
    }

    const blocksByDate = new Map();
    for (const blk of schedResult.blocks) {
      const sMin = toMinutes(blk.startTime);
      const eMin = toMinutes(blk.endTime);
      if (Number.isNaN(sMin) || Number.isNaN(eMin) || eMin <= sMin) {
        recordBug(i, persona, "Scheduler", `Invalid block time ${blk.startTime}-${blk.endTime}`, { blk });
        useFailed = true;
      }
      // Check collision with school busyBlocks
      const dayBusy = busyByDate.get(blk.date) || [];
      for (const bz of dayBusy) {
        if (sMin < bz.eMin && eMin > bz.sMin) {
          recordBug(i, persona, "Scheduler", `Study block ${blk.startTime}-${blk.endTime} overlaps busyBlock ${bz.b.startTime}-${bz.b.endTime} on ${blk.date}`);
          useFailed = true;
        }
      }
      if (!blocksByDate.has(blk.date)) blocksByDate.set(blk.date, []);
      blocksByDate.get(blk.date).push({ sMin, eMin, blk });
    }

    for (const [d, list] of blocksByDate.entries()) {
      list.sort((a, b) => a.sMin - b.sMin);
      for (let k = 1; k < list.length; k++) {
        if (list[k].sMin < list[k - 1].eMin) {
          recordBug(i, persona, "Scheduler", `Overlapping study blocks on ${d}`, {
            prev: list[k - 1].blk,
            curr: list[k].blk,
          });
          useFailed = true;
        }
      }
    }

    // 9. Exam Engine check
    if (subjects.length > 0) {
      const examState = getExamState({
        subjects,
        today: baseDate,
      });
      if (!examState || !Array.isArray(examState.allExams)) {
        recordBug(i, persona, "ExamEngine", "getExamState did not return valid allExams array");
        useFailed = true;
      }
    }

    // 10. Streak Engine check
    const focusLogs = [];
    for (let d = 0; d < 14; d++) {
      if (rand() > 0.4) {
        const dt = format(addDays(baseDate, -d), "yyyy-MM-dd");
        focusLogs.push({
          id: `fl-${i}-${d}`,
          subjectId: subjects[0]?.id || "general",
          startTime: `${dt}T16:00:00`,
          durationMinutes: 25,
          completed: true,
        });
      }
    }
    const streak = calculateStreak({
      tasks,
      focusLogs,
      frozenDates: [],
      freezesAvailable: randInt(0, 3),
      timetableEntries,
      daysOff,
      today: baseDate,
    });
    if (
      typeof streak.currentStreak !== "number" ||
      Number.isNaN(streak.currentStreak) ||
      streak.currentStreak < 0
    ) {
      recordBug(i, persona, "StreakEngine", `Invalid currentStreak: ${streak.currentStreak}`);
      useFailed = true;
    }

    // 11.Locale date formatting check
    const formatted = formatLocaleDate(baseDate, "EEEE, d MMMM yyyy");
    if (!formatted || formatted.includes("Invalid")) {
      recordBug(i, persona, "DateUtils", `Invalid formatted date: ${formatted}`);
      useFailed = true;
    }
  } catch (err) {
    recordBug(i, persona, "RuntimeCrash", err?.message || String(err));
    useFailed = true;
  }

  if (!useFailed) passedUses++;
}

console.log(`Completed ${TOTAL_USES} simulated consumer uses across ${PERSONAS.length} personas.`);
console.log(`Passed Uses: ${passedUses}/${TOTAL_USES}`);
console.log(`Bugs Found: ${bugsFound.length}\n`);

if (bugsFound.length > 0) {
  console.log("--- Sample Bugs Discovered ---");
  const uniqueSummary = new Map();
  for (const b of bugsFound) {
    const key = `${b.area}: ${b.message}`;
    if (!uniqueSummary.has(key)) {
      uniqueSummary.set(key, { count: 0, sample: b });
    }
    uniqueSummary.get(key).count++;
  }
  for (const [key, info] of uniqueSummary.entries()) {
    console.log(`[x${info.count}] ${key} (e.g. Use #${info.sample.useIndex} - ${info.sample.persona})`);
  }
  process.exit(1);
} else {
  console.log("ALL 1,000 SIMULATED CONSUMER USES PASSED WITH ZERO BUGS!");
}
