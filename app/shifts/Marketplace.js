import { useState, useEffect } from "react";
import { format, parseISO } from "date-fns";
import { th } from "date-fns/locale";
import { supabase } from "../../lib/supabaseClient";
import { resolveSlot } from "../../utils/shiftCatalog";
import { createShiftLookup } from "../../utils/shiftStatus";
import { plainText } from "../admin/roster/_components/rosterHelpers";

export default function Marketplace({ currentUser, initialRequests, onRefresh, shifts = [], schedules = {}, overrides = [] }) {
  const [requests, setRequests] = useState(initialRequests || []);
  const [isLoading, setIsLoading] = useState(false);
  const [toast, setToast] = useState(null);

  const showToast = (text, type = "success") => {
    setToast({ text, type });
    setTimeout(() => setToast(null), 4000);
  };

  useEffect(() => {
    fetchRequests();
  }, []);

  const fetchRequests = async () => {
    const { data } = await supabase
      .from("shift_swap_requests")
      .select(`
        *,
        requester:employees!requester_id(name, nickname, position),
        shift:shifts!old_shift_id(name, start_time, end_time)
      `)
      .eq("status", "PENDING_PEER")
      .is("target_peer_id", null)
      .order("target_date", { ascending: true });
    setRequests(data || []);
  };

  const handleAccept = async (reqId) => {
    setIsLoading(true);
    try {
      const res = await fetch("/api/shift-swap/respond", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          request_id: reqId,
          responder_id: currentUser.id,
          action: "ACCEPT"
        })
      });
      const data = await res.json();
      if (data.success) {
        showToast("รับกะงานสำเร็จ! ส่งต่อให้ผู้จัดการอนุมัติแล้ว", "success");
        fetchRequests();
        if (onRefresh) onRefresh();
      } else {
        showToast(data.error || "ไม่สามารถรับกะงานได้", "error");
      }
    } catch (e) {
      showToast("เกิดข้อผิดพลาดในการรับกะงาน", "error");
    } finally {
      setIsLoading(false);
    }
  };

  // The requester's actual slot that day (custom times respected), else the catalog shift.
  const lookup = createShiftLookup({ txs: overrides, templates: schedules, shifts });
  const slotFor = (req) => {
    const daySlots = lookup.slotsFor(req.requester_id, req.target_date).filter((sl) => !sl.isOff);
    const match = daySlots.find((sl) => String(sl.shiftId) === String(req.old_shift_id));
    if (match) return match;
    return resolveSlot({ shift_id: req.old_shift_id, shifts: req.shift }, shifts);
  };

  return (
    <section className="flex flex-col gap-4" aria-labelledby="market-title">
      {/* Toast */}
      {toast && (
        <div
          role={toast.type === "error" ? "alert" : "status"}
          className={`flex items-stretch border ${
            toast.type === "error" ? "border-error text-error bg-cream" : "border-charcoal text-charcoal bg-paper-2"
          }`}
        >
          <p className="flex-1 px-4 py-3 text-base">{toast.text}</p>
          <button
            type="button"
            onClick={() => setToast(null)}
            className="min-h-12 min-w-16 px-4 border-l border-rule text-base font-semibold hover:bg-paper-3 transition-colors duration-150"
          >
            ปิด
          </button>
        </div>
      )}

      <div className="bg-cream border border-rule px-4 py-3 flex items-baseline justify-between gap-3">
        <h2 id="market-title" className="font-head text-xl text-charcoal">ตลาดแลกกะ</h2>
        <span className="text-sm text-neutral">
          <span className="font-num">{requests.length}</span> รายการ
        </span>
      </div>

      {requests.length === 0 ? (
        <p className="bg-cream border border-rule px-4 py-6 text-center text-base text-neutral">
          ยังไม่มีกะที่เปิดให้แลก
        </p>
      ) : (
        <ul className="flex flex-col gap-4">
          {requests.map((req) => {
            const slot = slotFor(req);
            const isMine = req.requester_id === currentUser.id;
            return (
              <li key={req.id} className="bg-cream border border-charcoal">
                <div className="px-4 py-3 border-b border-rule flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-base font-semibold text-charcoal">
                      {req.requester?.nickname || req.requester?.name}
                    </p>
                    <p className="text-sm text-neutral">
                      {req.requester?.position || "พนักงาน"} ·{" "}
                      <span className="font-semibold text-plum">{req.type === "GIVE_AWAY" ? "ยกกะให้" : "แลกกะ"}</span>
                    </p>
                  </div>
                  <div className="shrink-0 text-right">
                    <p className="font-num text-base text-charcoal">
                      {format(parseISO(req.target_date), "d MMM yyyy", { locale: th })}
                    </p>
                    <p className="text-sm text-neutral">{format(parseISO(req.target_date), "EEEE", { locale: th })}</p>
                  </div>
                </div>

                <dl className="px-4 py-3 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
                  <dt className="text-sm text-neutral">กะ</dt>
                  <dd className="text-base text-charcoal">{plainText(slot.label)}</dd>
                  <dt className="text-sm text-neutral">เวลา</dt>
                  <dd className="font-num text-base text-charcoal">{slot.hasTime ? `${slot.start}–${slot.end}` : "-"}</dd>
                </dl>

                {req.notes && (
                  <p className="mx-4 mb-3 pl-3 border-l-2 border-plum text-base text-subtle">{req.notes}</p>
                )}

                <button
                  type="button"
                  onClick={() => handleAccept(req.id)}
                  disabled={isLoading || isMine}
                  className={`w-full min-h-12 px-4 border-t text-base font-semibold transition-colors duration-150 ${
                    isMine
                      ? "border-rule bg-paper-2 text-neutral cursor-not-allowed"
                      : "border-plum bg-plum hover:bg-plum-2 text-cream disabled:opacity-50"
                  }`}
                >
                  {isMine ? "คำขอของคุณ" : "รับกะนี้"}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
