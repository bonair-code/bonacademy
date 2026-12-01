import { collection, onSnapshot, query, where } from "firebase/firestore";
import type { Timestamp } from "firebase/firestore";
import { useEffect, useMemo, useState } from "react";
import { db } from "./firebase";
import { requirementFor, type Scope } from "./requirements";
import { heldMethods, methodBreakdown, methodsOf, worstOf } from "./methods";
import { isStaffRole, type Role } from "./auth";
import {
  groupSubjects,
  isAssignmentOpen,
  keyOf,
  methodRecordIndex,
  openAssignmentSet,
  pickLatest,
  resolveSubjectCoverage,
} from "./records";

/**
 * Kurum uygunluk özeti — Training Follow-Up ile AYNI hesabı yapar, ama
 * satır satır matris yerine "kimde ne eksik" listesi üretir.
 *
 * Dashboard bunu kullanıyor: bir admin/müdür açtığında görmesi gereken şey
 * kendi üç ataması değil, kurumun nerede açık verdiği.
 */

const DAY = 86400000;

export type Finding = {
  userId: string;
  userName: string;
  departmentId: string | null;
  courseId: string;
  courseTitle: string;
  /**
   * MISSING: kişi bu eğitime sahip değil — hiç alınmamış ya da atanmış ama
   *          vadesi geçmiş. EXPIRED: almış, geçerliliği dolmuş.
   * SOON:    geçerliliği 90 gün içinde dolacak.
   */
  kind: "MISSING" | "EXPIRED" | "SOON";
  /** Kalan gün; negatif = geçmiş. MISSING'te vadesi geçmişse gecikme. */
  days: number | null;
};

export type ComplianceSummary = {
  loading: boolean;
  findings: Finding[];
  missing: number;
  expired: number;
  soon: number;
  /** Açığı olan personel sayısı (aynı kişi birden çok satırda sayılmaz). */
  staffAtRisk: number;
  staffTotal: number;
  /** Okuma reddedildiyse mesaj — ekran yanlış tabloyu doğruymuş gibi sunmasın. */
  error: string | null;
};

type AnyRow = Record<string, any>;

export function useCompliance(
  profile: { uid: string; departmentId: string | null } | null,
  role: Role | null
): ComplianceSummary {
  const [users, setUsers] = useState<AnyRow[]>([]);
  const [courses, setCourses] = useState<AnyRow[]>([]);
  const [scopes, setScopes] = useState<Scope[]>([]);
  const [certs, setCerts] = useState<AnyRow[]>([]);
  const [assignments, setAssignments] = useState<AnyRow[]>([]);
  const [externals, setExternals] = useState<AnyRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    if (!profile || !role) return;
    // Müdür yalnızca kendi departmanını okuyabilir; kapsamsız sorgu komple
    // reddedilir, o yüzden her koleksiyon role göre daraltılır.
    const seesAll = role === "ADMIN" || role === "INSTRUCTOR";
    const dept = profile.departmentId;
    const scoped = (name: string, field: string) =>
      seesAll ? query(collection(db, name)) : query(collection(db, name), where(field, "==", dept));
    // Okuma reddedilirse veri boş kalır ve ekran "eksik" gösterir; sessizce
    // yutmak yanlış tabloyu doğruymuş gibi sunuyordu.
    const onErr = (e: { message: string }) => setErr(e.message);

    const subs = [
      onSnapshot(
        scoped("users", "departmentId"),
        (s) => {
          setUsers(s.docs.map((d) => ({ id: d.id, ...(d.data() as AnyRow) })));
          setLoading(false);
        },
        () => setLoading(false)
      ),
      onSnapshot(collection(db, "courses"), (s) =>
        setCourses(s.docs.map((d) => ({ id: d.id, ...(d.data() as AnyRow) })))
      ),
      onSnapshot(collection(db, "jobTitles"), (s) =>
        setScopes(s.docs.map((d) => ({ id: d.id, ...(d.data() as any) })))
      ),
      onSnapshot(scoped("certificates", "userDepartmentId"), (s) =>
        setCerts(s.docs.map((d) => d.data() as AnyRow)), onErr),
      onSnapshot(scoped("assignments", "userDepartmentId"), (s) =>
        setAssignments(s.docs.map((d) => d.data() as AnyRow)), onErr),
      onSnapshot(scoped("externalTrainings", "userDepartmentId"), (s) =>
        setExternals(s.docs.map((d) => d.data() as AnyRow)), onErr),
    ];
    return () => subs.forEach((u) => u());
  }, [profile?.uid, profile?.departmentId, role]);

  return useMemo(() => {
    const now = Date.now();

    // (userId|courseId) → EN SON tamamlama. İç sertifika + dış eğitim birlikte.
    //
    // Dış kaydın geçerliliği kursun tekrar süresinden değil, belgenin kendi
    // bitiş tarihinden gelir — bu yüzden tarih ile birlikte taşınır. Aynı kurs
    // için birden fazla dış kayıt olabiliyor; kazanan en son TAMAMLANAN kayıt
    // olmalı. Eskiden döngüde en son gelen kazanıyordu, yani rastgeleydi.
    // Biçim lib/records.ts'in beklediği biçim: matris ve kişi sayfası da
    // aynı haritayı veriyor, üç ekran aynı fonksiyonu paylaşsın diye.
    type Done = { date: Date; external: string | null; expiresAt: Date | null };
    const done = new Map<string, Done>();
    const put = (uid: string, cid: string, d: Done | null) => {
      if (!uid || !cid || !d) return;
      pickLatest(done, keyOf(uid, cid), d);
    };
    for (const c of certs) {
      const d = (c.issuedAt as Timestamp)?.toDate?.();
      if (d) put(c.userId, c.courseId, { date: d, external: null, expiresAt: null });
    }
    for (const e of externals) {
      const d = (e.completedAt as Timestamp)?.toDate?.();
      if (d)
        put(e.userId, e.courseId, {
          date: d,
          external: "External",
          expiresAt: (e.expiresAt as Timestamp)?.toDate?.() ?? null,
        });
    }

    /** (userId, courseId) → o kursun bütün dış kayıtları; metod dökümü için. */
    const methodRecs = methodRecordIndex(externals);

    /** Konu üyeleri — kurs kimliğinden konuyu karşılayan bütün kurslara. */
    const courseRows = courses as (AnyRow & { id: string; title: string })[];
    const courseById = new Map(courseRows.map((c) => [c.id, c]));
    const subjects = groupSubjects(courseRows);
    const membersOf = new Map<string, typeof courseRows>();
    for (const sub of subjects) for (const m of sub.members) membersOf.set(m.id, sub.members);

    const openAssignments = assignments.filter((a) => isAssignmentOpen(a.status));
    const assignedSet = openAssignmentSet(assignments);
    const openByKey = new Map(openAssignments.map((a) => [keyOf(a.userId, a.courseId), a]));

    // Müşteri personel değil: kurum uyum yüzdesini ve eksik listesini bozmasın.
    const activeUsers = users.filter((u) => u.isActive !== false && isStaffRole(u.role));
    const findings: Finding[] = [];

    for (const u of activeUsers) {
      for (const c of courses) {
        if (!requirementFor(c as any, u.jobTitleIds ?? [], scopes, u.subScopeIds ?? [])) continue;
        // Takibi elle durdurulmuş eğitim uyarı üretmez — zorunlu olsa da.
        // Kararı veren admin; matris ve basılı form "OFF" ile gösteriyor.
        if ((u.untrackedCourseIds ?? []).includes(c.id)) continue;
        const k = `${u.id}|${c.id}`;
        /**
         * Gereklilik kursun KENDİ kaydıyla, eşdeğer eğitimle ya da aynı
         * konudaki başka bir kursla (ilk ↔ devamlılık) karşılanmış olabilir.
         * Kural tek yerde: lib/records.ts.
         */
        const cover = resolveSubjectCoverage(
          u.id,
          membersOf.get(c.id) ?? [c as (typeof courseRows)[number]],
          done,
          courseById
        );
        const base = {
          userId: u.id,
          userName: u.name ?? "",
          departmentId: u.departmentId ?? null,
          courseId: c.id,
          courseTitle: c.title ?? "",
        };

        /**
         * Metod bazlı eğitim: en kötü metod belirler. Follow-Up matrisi ile
         * AYNI kuralı kullanmak zorunda — iki ekranın farklı cevap vermesi
         * daha önce başımıza gelmişti.
         */
        const ticked = heldMethods(u, c.id);
        if (methodsOf(c as any).length > 0 && ticked.length > 0) {
          const rows = methodBreakdown(ticked, methodRecs.get(k) ?? []);
          const w = worstOf(rows);
          if (w.missing.length > 0) {
            findings.push({
              ...base,
              courseTitle: `${base.courseTitle} (${w.missing.join(", ")})`,
              kind: "MISSING",
              days: null,
            });
            continue;
          }
          if (w.expiry) {
            const days = Math.round((w.expiry.getTime() - now) / DAY);
            if (days < 0) findings.push({ ...base, kind: "EXPIRED", days });
            else if (days <= 90) findings.push({ ...base, kind: "SOON", days });
          }
          continue;
        }
        if (!cover) {
          // Atanmış ve vadesi GELMEMİŞSE açık sayılmaz — iş sürüyor.
          // Vadesi geçmişse kişi o eğitime sahip değil demektir; eksik.
          const a = openByKey.get(k);
          const due = (a?.dueDate as Timestamp)?.toMillis?.() ?? null;
          const late = due !== null && due < now;
          if (!assignedSet.has(k) || late) {
            findings.push({
              ...base,
              kind: "MISSING",
              days: late && due !== null ? Math.round((due - now) / DAY) : null,
            });
          }
          continue;
        }
        // Bitiş tarihini kapsama veriyor: dış belgede belgenin kendi
        // tarihi, iç sertifikada kaydın geldiği kursun tekrar süresi.
        const exp = cover.expiry;
        if (!exp) continue;
        const days = Math.round((exp.getTime() - now) / DAY);
        if (days < 0) findings.push({ ...base, kind: "EXPIRED", days });
        else if (days <= 90) findings.push({ ...base, kind: "SOON", days });
      }
    }

    /**
     * Kaydı olan ama kapsamında ZORUNLU OLMAYAN eğitimler.
     *
     * Yukarıdaki döngü yalnızca zorunlu eğitimleri tarıyor. Kişinin
     * elinde duran ama kapsamında zorunlu olmayan bir kayıt — ya da hiç
     * kapsamı olmayan birinin bütün kayıtları — bitmek üzereyken panelde
     * hiç görünmüyordu. Matris aynı hücreyi kırmızı boyuyordu: iki ekran
     * aynı kişi için farklı şey söylüyordu.
     *
     * Borescope ve engine run-up da buraya düşüyor: o yetkiler kişi ve
     * motor/uçak tipi bazında veriliyor, hiçbir kapsamda zorunlu değil.
     *
     * Yalnızca BİTİŞ uyarısı üretiliyor; "eksik" uyarısı ÜRETİLMİYOR —
     * zorunlu olmayan bir eğitimi kimseye eksik yazmak yanlış olur.
     */
    for (const u of activeUsers) {
      /**
       * KONU üzerinde dönülüyor, kurs üzerinde değil. Bir konunun birden
       * çok kursu olabiliyor (ilk eğitim + o revizyona özel sürüm); kurs
       * üzerinde dönüp kapsamayı konudan almak, aynı kaydı her üye için
       * bir kez listeliyordu.
       */
      for (const sub of subjects) {
        // Üyelerden biri bile zorunluysa üstteki döngü zaten ele aldı.
        if (
          sub.members.some((m) =>
            requirementFor(m as any, u.jobTitleIds ?? [], scopes, u.subScopeIds ?? [])
          )
        )
          continue;
        // Takibi elle durdurulmuşsa uyarı yok. Bayrak hangi üyeye
        // yazıldıysa konunun tamamını susturur.
        const untracked = u.untrackedCourseIds ?? [];
        if (sub.members.some((m) => untracked.includes(m.id))) continue;

        // Metod bazlı eğitimde en kötü metod belirler — üstteki döngüyle
        // aynı kural, iki ekran ayrışmasın.
        const mc = sub.members.find((m) => methodsOf(m as any).length > 0) ?? sub.primary;
        const ticked = heldMethods(u, mc.id);
        const worst =
          methodsOf(mc as any).length > 0 && ticked.length > 0
            ? worstOf(methodBreakdown(ticked, methodRecs.get(`${u.id}|${mc.id}`) ?? []))
            : null;
        if (worst && worst.missing.length > 0) continue; // elinde yok; "eksik" demiyoruz
        const exp = worst
          ? worst.expiry
          : resolveSubjectCoverage(u.id, sub.members, done, courseById)?.expiry ?? null;
        if (!exp) continue;
        const days = Math.round((exp.getTime() - now) / DAY);
        if (days > 90) continue;
        findings.push({
          userId: u.id,
          userName: u.name ?? "",
          departmentId: u.departmentId ?? null,
          courseId: sub.primary.id,
          courseTitle: sub.name,
          kind: days < 0 ? "EXPIRED" : "SOON",
          days,
        });
      }
    }

    // En acil önce: süresi geçmiş → eksik → yaklaşan.
    const rank = { EXPIRED: 0, MISSING: 1, SOON: 2 } as const;
    findings.sort((a, b) => rank[a.kind] - rank[b.kind] || (a.days ?? 0) - (b.days ?? 0));

    return {
      loading,
      error: err,
      findings,
      missing: findings.filter((f) => f.kind === "MISSING").length,
      expired: findings.filter((f) => f.kind === "EXPIRED").length,
      soon: findings.filter((f) => f.kind === "SOON").length,
      staffAtRisk: new Set(findings.map((f) => f.userId)).size,
      staffTotal: activeUsers.length,
    };
  }, [users, courses, scopes, certs, assignments, externals, loading]);
}
