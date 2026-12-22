(function (root, factory) {
    const api = factory();
    if (typeof module === "object" && module.exports) {
        module.exports = api;
    } else {
        root.ReviewerState = api;
    }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
    "use strict";

    const RETRY_DELAY_MS = 2 * 60 * 1000;
    const ANKI_RETRY_DELAYS_MS = [
        RETRY_DELAY_MS,
        5 * 60 * 1000,
        15 * 60 * 1000,
        30 * 60 * 1000
    ];

    function parseStoredArray(storage, key) {
        const raw = storage.getItem(key);
        if (!raw) return [];
        try {
            const parsed = JSON.parse(raw);
            return Array.isArray(parsed) ? parsed : [];
        } catch (error) {
            console.warn(`[Feeeeed Sync] Resetting invalid local data at ${key}.`, error);
            storage.removeItem(key);
            return [];
        }
    }

    class DurableOutbox {
        constructor(
            storage,
            deckId,
            now = () => Date.now(),
            keyPrefix = "anki_outbox_v2",
            retryDelaysMs = [RETRY_DELAY_MS]
        ) {
            this.storage = storage;
            this.deckId = deckId;
            this.now = now;
            this.key = `${keyPrefix}_${deckId}`;
            this.retryDelaysMs = retryDelaysMs;
            this.records = parseStoredArray(storage, this.key);
        }

        save() {
            this.storage.setItem(this.key, JSON.stringify(this.records));
        }

        mergeStored() {
            // Deferred entries may be canceled by another tab; storage is authoritative for them.
            const merged = new Map(
                this.records.filter(record => !record.send_after)
                    .map(record => [record.event.event_id, record])
            );
            parseStoredArray(this.storage, this.key).forEach(record => {
                const existing = merged.get(record.event.event_id);
                if (
                    !existing
                    || (!existing.last_attempt_at && record.last_attempt_at)
                ) {
                    merged.set(record.event.event_id, record);
                }
            });
            this.records = [...merged.values()];
        }

        events() {
            this.mergeStored();
            return this.records.map(record => record.event);
        }

        pendingCount() {
            this.mergeStored();
            return this.records.length;
        }

        hasUnattempted() {
            this.mergeStored();
            return this.records.some(record => !record.last_attempt_at);
        }

        enqueue(event, delayMs = 0) {
            this.mergeStored();
            if (!this.records.some(record => record.event.event_id === event.event_id)) {
                const record = { event, last_attempt_at: null };
                if (delayMs > 0) record.send_after = this.now() + delayMs;
                this.records.push(record);
                this.save();
            }
        }

        latestUndoable() {
            this.mergeStored();
            const latest = this.records[this.records.length - 1];
            return latest?.send_after > this.now() && !latest.last_attempt_at
                ? latest
                : null;
        }

        cancelDeferred(eventId) {
            const latest = this.latestUndoable();
            if (!latest || latest.event.event_id !== eventId) return false;
            this.records.pop();
            this.save();
            return true;
        }

        acknowledge(eventIds) {
            this.mergeStored();
            const acknowledged = new Set(eventIds || []);
            const retained = this.records.filter(
                record => !acknowledged.has(record.event.event_id)
            );
            if (retained.length !== this.records.length) {
                this.records = retained;
                this.save();
            }
        }

        retryable(force = false) {
            this.mergeStored();
            const now = this.now();
            const ready = this.records.filter(record =>
                !record.send_after || record.send_after <= now
            );
            const shouldSend = force || ready.some(record =>
                !record.last_attempt_at
                || Date.parse(record.last_attempt_at) <= now -
                    this.retryDelaysMs[Math.min(
                        Math.max(0, Number(record.attempt_count || 1) - 1),
                        this.retryDelaysMs.length - 1
                    )]
            );
            return shouldSend
                ? ready.map(record => record.event)
                : [];
        }

        markAttempt(eventIds) {
            this.mergeStored();
            const attempted = new Set(eventIds);
            const timestamp = new Date(this.now()).toISOString();
            this.records.forEach(record => {
                if (attempted.has(record.event.event_id)) {
                    record.last_attempt_at = timestamp;
                    record.attempt_count = Number(record.attempt_count || 0) + 1;
                }
            });
            this.save();
        }

        markFailed(eventIds) {
            this.mergeStored();
            const failed = new Set(eventIds);
            this.records.forEach(record => {
                if (failed.has(record.event.event_id)) {
                    record.last_attempt_at = null;
                }
            });
            this.save();
        }
    }

    function createReviewEvent(deckId, cardId, rating, reviewedAt, eventId) {
        return {
            deck_id: deckId,
            card_id: cardId,
            rating,
            reviewed_at: reviewedAt,
            event_id: eventId
        };
    }

    function createVocabularyCandidateEvent(
        programId,
        candidateId,
        action,
        occurredAt,
        eventId
    ) {
        if (!["approve", "reject"].includes(action)) {
            throw new Error(`Unsupported vocabulary candidate action: ${action}`);
        }
        return {
            program_id: programId,
            candidate_id: candidateId,
            action,
            occurred_at: occurredAt,
            event_id: eventId
        };
    }

    function reconcileCards(serverCards, pendingEvents) {
        const cards = (serverCards || []).map(card => ({ ...card }));
        const sortedEvents = [...(pendingEvents || [])].sort(
            (left, right) => Date.parse(left.reviewed_at) - Date.parse(right.reviewed_at)
        );

        sortedEvents.forEach(event => {
            const index = cards.findIndex(card =>
                card.id === event.card_id
                && (!card.deck_id || card.deck_id === event.deck_id)
            );
            if (index < 0) return;
            const card = cards[index];
            if (Date.parse(card.available_at) > Date.parse(event.reviewed_at)) return;
            cards.splice(index, 1);
            if (event.rating === "again") {
                cards.push({
                    ...card,
                    available_at: new Date(
                        Date.parse(event.reviewed_at) + 10 * 60 * 1000
                    ).toISOString()
                });
            }
        });
        return cards;
    }

    function groupReviewEventsByDeck(events) {
        const groups = new Map();
        (events || []).forEach(event => {
            if (!event || typeof event.deck_id !== "string" || !event.deck_id) {
                throw new Error("Review event is missing its deck ID.");
            }
            if (!groups.has(event.deck_id)) groups.set(event.deck_id, []);
            groups.get(event.deck_id).push(event);
        });
        return groups;
    }

    function reconcileVocabularyCandidates(serverCandidates, pendingEvents) {
        const decidedIds = new Set(
            (pendingEvents || []).map(event => event.candidate_id)
        );
        return (serverCandidates || [])
            .filter(candidate => !decidedIds.has(candidate.id))
            .map(candidate => ({ ...candidate }));
    }

    function reconcilePdfItems(serverItems, pendingEvents) {
        const openedIds = new Set(
            (pendingEvents || [])
                .filter(event => event.action === "open")
                .map(event => event.pdf_id)
        );
        const completedIds = new Set(
            (pendingEvents || [])
                .filter(event => event.action === "complete")
                .map(event => event.pdf_id)
        );
        return (serverItems || [])
            .filter(item => !completedIds.has(item.id))
            .map(item => ({
                ...item,
                opened: Boolean(item.opened || openedIds.has(item.id))
            }));
    }

    function escapeRegExp(value) {
        return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }

    function getSpeechSpec(content) {
        if (!content || typeof content !== "object") return null;
        if (
            content.speak
            && typeof content.speak.text === "string"
            && content.speak.text
            && typeof content.speak.lang === "string"
            && content.speak.lang
        ) {
            return { text: content.speak.text, lang: content.speak.lang };
        }
        if (typeof content.speak_cantonese === "string" && content.speak_cantonese) {
            return { text: content.speak_cantonese, lang: "yue-HK" };
        }
        return null;
    }

    function speechLanguageProfile(lang) {
        const normalized = String(lang || "").trim().replaceAll("_", "-");
        if (/^(?:yue(?:-|$)|zh-(?:hant-)?hk$)/i.test(normalized)) {
            return {
                label: "Cantonese",
                buttonText: "Play Cantonese",
                matchers: [
                    { pattern: /^(?:yue(?:-|$)|zh-(?:hant-)?hk$)/i, fallbackLabel: null }
                ],
                missingMessage: "No Cantonese voice is available. Enable a Cantonese voice in iPhone Accessibility settings, then retry in Safari."
            };
        }
        if (/^(?:zh(?:-|$)|cmn(?:-|$))/i.test(normalized)) {
            return {
                label: "Mandarin",
                buttonText: "Play Mandarin",
                matchers: [
                    { pattern: /^(?:zh-(?:hans-)?cn|zh-hans|cmn(?:-hans)?(?:-cn)?)$/i, fallbackLabel: null },
                    { pattern: /^(?:zh-(?:hant-)?tw|zh-(?:hans-)?sg|cmn(?:-|$)|zh$)/i, fallbackLabel: null }
                ],
                missingMessage: "No Mandarin voice is available. Enable a Mandarin voice in iPhone Accessibility settings, then retry in Safari."
            };
        }
        if (/^sk(?:-|$)/i.test(normalized)) {
            return {
                label: "Slovak",
                buttonText: "Play Slovak",
                matchers: [
                    { pattern: /^sk(?:-|$)/i, fallbackLabel: null },
                    { pattern: /^cs(?:-|$)/i, fallbackLabel: "Czech" }
                ],
                missingMessage: "No Slovak or Czech voice is available. Enable a Slovak or Czech voice in iPhone Accessibility settings, then retry in Safari."
            };
        }
        const primary = normalized.split("-")[0];
        const matchers = [];
        if (normalized) {
            matchers.push({
                pattern: new RegExp(`^${escapeRegExp(normalized)}$`, "i"),
                fallbackLabel: null
            });
        }
        if (primary) {
            matchers.push({
                pattern: new RegExp(`^${escapeRegExp(primary)}(?:-|$)`, "i"),
                fallbackLabel: null
            });
        }
        return {
            label: normalized || "Audio",
            buttonText: "Play Audio",
            matchers,
            missingMessage: `No ${normalized || "matching"} voice is available. Enable a voice in iPhone Accessibility settings, then retry in Safari.`
        };
    }

    function selectSpeechVoice(voices, lang) {
        const profile = speechLanguageProfile(lang);
        const list = Array.isArray(voices) ? voices : [];
        for (const matcher of profile.matchers) {
            const voice = list.find(candidate =>
                candidate
                && typeof candidate.lang === "string"
                && matcher.pattern.test(candidate.lang.replaceAll("_", "-"))
            );
            if (voice) {
                return { voice, fallbackLabel: matcher.fallbackLabel, profile };
            }
        }
        return { voice: null, fallbackLabel: null, profile };
    }

    return {
        DurableOutbox,
        ANKI_RETRY_DELAYS_MS,
        RETRY_DELAY_MS,
        createReviewEvent,
        createVocabularyCandidateEvent,
        groupReviewEventsByDeck,
        reconcileCards,
        reconcileVocabularyCandidates,
        reconcilePdfItems,
        getSpeechSpec,
        speechLanguageProfile,
        selectSpeechVoice
    };
});
