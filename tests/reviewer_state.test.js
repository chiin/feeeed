"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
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
} = require("../reviewer_state.js");

class MemoryStorage {
    constructor() {
        this.values = new Map();
    }
    getItem(key) {
        return this.values.has(key) ? this.values.get(key) : null;
    }
    setItem(key, value) {
        this.values.set(key, value);
    }
    removeItem(key) {
        this.values.delete(key);
    }
}

test("durable outbox survives reload and retries after a network failure", () => {
    const storage = new MemoryStorage();
    let now = Date.parse("2026-08-30T02:00:00Z");
    const event = createReviewEvent(
        "hsk", "hsk-1", "good", new Date(now).toISOString(), "event-1"
    );
    const first = new DurableOutbox(storage, "hsk", () => now);
    first.enqueue(event);
    first.markAttempt(["event-1"]);

    const reloaded = new DurableOutbox(storage, "hsk", () => now);
    assert.equal(reloaded.events().length, 1);
    assert.equal(reloaded.retryable().length, 0);
    reloaded.markFailed(["event-1"]);
    assert.equal(reloaded.retryable().length, 1);

    reloaded.markAttempt(["event-1"]);
    now += RETRY_DELAY_MS;
    assert.equal(reloaded.retryable().length, 1);
});

test("Anki retries back off after accepted dispatches", () => {
    const storage = new MemoryStorage();
    let now = Date.parse("2026-08-30T02:00:00Z");
    const outbox = new DurableOutbox(
        storage,
        "hsk",
        () => now,
        "anki_outbox_v2",
        ANKI_RETRY_DELAYS_MS
    );
    outbox.enqueue(createReviewEvent(
        "hsk", "hsk-1", "good", new Date(now).toISOString(), "event-1"
    ));

    outbox.markAttempt(["event-1"]);
    now += ANKI_RETRY_DELAYS_MS[0] - 1;
    assert.equal(outbox.retryable().length, 0);
    now += 1;
    assert.equal(outbox.retryable().length, 1);

    outbox.markAttempt(["event-1"]);
    now += ANKI_RETRY_DELAYS_MS[1] - 1;
    assert.equal(outbox.retryable().length, 0);
    now += 1;
    assert.equal(outbox.retryable().length, 1);

    outbox.markAttempt(["event-1"]);
    now += ANKI_RETRY_DELAYS_MS[2];
    assert.equal(outbox.retryable().length, 1);
    outbox.markAttempt(["event-1"]);
    now += ANKI_RETRY_DELAYS_MS[3];
    assert.equal(outbox.retryable().length, 1);
    outbox.markAttempt(["event-1"]);
    now += ANKI_RETRY_DELAYS_MS[3];
    assert.equal(outbox.retryable().length, 1);
});

test("outbox reports unattempted and acknowledged state", () => {
    const storage = new MemoryStorage();
    const outbox = new DurableOutbox(storage, "hsk");
    outbox.enqueue(createReviewEvent(
        "hsk", "hsk-1", "good", "2026-08-30T02:00:00Z", "event-1"
    ));
    assert.equal(outbox.pendingCount(), 1);
    assert.equal(outbox.hasUnattempted(), true);

    outbox.markAttempt(["event-1"]);
    assert.equal(outbox.hasUnattempted(), false);
    outbox.acknowledge(["event-1"]);
    assert.equal(outbox.pendingCount(), 0);
});

test("acknowledged events are removed from the durable outbox", () => {
    const storage = new MemoryStorage();
    const outbox = new DurableOutbox(storage, "hsk");
    outbox.enqueue(createReviewEvent(
        "hsk", "hsk-1", "good", "2026-08-30T02:00:00Z", "event-1"
    ));
    outbox.acknowledge(["event-1"]);
    assert.deepEqual(outbox.events(), []);
});

test("a new event resends every unacknowledged event cumulatively", () => {
    const storage = new MemoryStorage();
    const now = Date.parse("2026-08-30T02:00:00Z");
    const outbox = new DurableOutbox(storage, "hsk", () => now);
    outbox.enqueue(createReviewEvent(
        "hsk", "hsk-1", "good", "2026-08-30T02:00:00Z", "event-1"
    ));
    outbox.markAttempt(["event-1"]);
    assert.deepEqual(outbox.retryable(), []);

    outbox.enqueue(createReviewEvent(
        "hsk", "hsk-2", "easy", "2026-08-30T02:01:00Z", "event-2"
    ));
    assert.deepEqual(
        outbox.retryable().map(event => event.event_id),
        ["event-1", "event-2"]
    );
});

test("concurrent tabs merge events instead of overwriting them", () => {
    const storage = new MemoryStorage();
    const firstTab = new DurableOutbox(storage, "hsk");
    const secondTab = new DurableOutbox(storage, "hsk");
    firstTab.enqueue(createReviewEvent(
        "hsk", "hsk-1", "good", "2026-08-30T02:00:00Z", "event-1"
    ));
    secondTab.enqueue(createReviewEvent(
        "hsk", "hsk-2", "easy", "2026-08-30T02:01:00Z", "event-2"
    ));
    assert.deepEqual(
        firstTab.events().map(event => event.event_id).sort(),
        ["event-1", "event-2"]
    );
});

test("local reconciliation removes ratings and delays Again by ten minutes", () => {
    const cards = [{
        id: "hsk-1",
        available_at: "2026-08-30T02:00:00Z",
        front: {},
        back: {}
    }];
    const again = createReviewEvent(
        "hsk", "hsk-1", "again", "2026-08-30T02:01:00Z", "again-1"
    );
    const delayed = reconcileCards(cards, [again]);
    assert.equal(delayed.length, 1);
    assert.equal(delayed[0].available_at, "2026-08-30T02:11:00.000Z");

    const good = createReviewEvent(
        "hsk", "hsk-1", "good", "2026-08-30T02:11:00Z", "good-1"
    );
    assert.deepEqual(reconcileCards(cards, [again, good]), []);
});

test("combined reconciliation distinguishes identical IDs from different decks", () => {
    const cards = [
        {
            id: "shared",
            deck_id: "hsk",
            available_at: "2026-08-30T02:00:00Z"
        },
        {
            id: "shared",
            deck_id: "mandarin_sentences",
            available_at: "2026-08-30T02:00:00Z"
        }
    ];
    const event = createReviewEvent(
        "mandarin_sentences",
        "shared",
        "good",
        "2026-08-30T02:01:00Z",
        "sentence-event"
    );

    assert.deepEqual(
        reconcileCards(cards, [event]).map(card => card.deck_id),
        ["hsk"]
    );
});

test("combined outbox events are grouped by authoritative source deck", () => {
    const events = [
        createReviewEvent(
            "hsk", "word-1", "good", "2026-08-30T02:00:00Z", "word-event"
        ),
        createReviewEvent(
            "mandarin_sentences",
            "sentence-1",
            "easy",
            "2026-08-30T02:01:00Z",
            "sentence-event"
        ),
        createReviewEvent(
            "hsk", "word-2", "hard", "2026-08-30T02:02:00Z", "word-event-2"
        )
    ];

    const groups = groupReviewEventsByDeck(events);

    assert.deepEqual(
        groups.get("hsk").map(event => event.event_id),
        ["word-event", "word-event-2"]
    );
    assert.deepEqual(
        groups.get("mandarin_sentences").map(event => event.event_id),
        ["sentence-event"]
    );
});

test("candidate decisions are durable and hide locally decided candidates", () => {
    const storage = new MemoryStorage();
    const outbox = new DurableOutbox(
        storage,
        "slovak_reading",
        undefined,
        "vocabulary_candidate_outbox_v1"
    );
    const event = createVocabularyCandidateEvent(
        "slovak_reading",
        "candidate-1",
        "approve",
        "2026-09-06T08:00:00Z",
        "candidate-event-1"
    );
    outbox.enqueue(event);

    const candidates = reconcileVocabularyCandidates(
        [
            { id: "candidate-1", surface_form: "kniha" },
            { id: "candidate-2", surface_form: "stôl" }
        ],
        outbox.events()
    );

    assert.deepEqual(candidates.map(candidate => candidate.id), ["candidate-2"]);
    assert.equal(outbox.events()[0].action, "approve");
});

test("candidate events reject unsupported actions", () => {
    assert.throws(
        () => createVocabularyCandidateEvent(
            "slovak_reading",
            "candidate-1",
            "maybe",
            "2026-09-06T08:00:00Z",
            "candidate-event-1"
        ),
        /Unsupported vocabulary candidate action/
    );
});

test("PDF reconciliation hides locally completed items until acknowledged", () => {
    const items = [
        { id: "first.pdf", title: "First" },
        { id: "second.pdf", title: "Second" }
    ];
    const pending = [{
        event_id: "event-1",
        stream_id: "economics",
        action: "complete",
        pdf_id: "first.pdf",
        occurred_at: "2026-08-30T02:00:00Z"
    }];
    assert.deepEqual(
        reconcilePdfItems(items, pending).map(item => item.id),
        ["second.pdf"]
    );
});

test("PDF reconciliation marks pending opens without removing the item", () => {
    const items = [{ id: "first.pdf", title: "First", opened: false }];
    const pending = [{
        event_id: "open-1",
        stream_id: "economics",
        action: "open",
        pdf_id: "first.pdf",
        occurred_at: "2026-08-30T02:00:00Z"
    }];

    assert.deepEqual(
        reconcilePdfItems(items, pending),
        [{ id: "first.pdf", title: "First", opened: true }]
    );
});

test("PDF and Anki outboxes use separate storage namespaces", () => {
    const storage = new MemoryStorage();
    const anki = new DurableOutbox(storage, "shared");
    const pdf = new DurableOutbox(
        storage, "shared", undefined, "pdf_outbox_v2"
    );
    anki.enqueue(createReviewEvent(
        "shared", "card-1", "good", "2026-08-30T02:00:00Z", "anki-1"
    ));
    pdf.enqueue({
        event_id: "pdf-1",
        stream_id: "shared",
        action: "continue",
        occurred_at: "2026-08-30T02:00:00Z"
    });
    assert.equal(anki.events()[0].event_id, "anki-1");
    assert.equal(pdf.events()[0].event_id, "pdf-1");
});

test("speech spec reads generalized speak field and legacy speak_cantonese", () => {
    assert.deepEqual(
        getSpeechSpec({ speak: { text: "mesto", lang: "sk-SK" } }),
        { text: "mesto", lang: "sk-SK" }
    );
    assert.deepEqual(
        getSpeechSpec({ speak_cantonese: "飲茶" }),
        { text: "飲茶", lang: "yue-HK" }
    );
    assert.equal(getSpeechSpec({ text: "hello" }), null);
});

test("speech voice selection matches Mandarin without picking Cantonese", () => {
    const voices = [
        { name: "Sinji", lang: "zh-HK" },
        { name: "Meijia", lang: "zh_TW" },
        { name: "Tingting", lang: "zh-CN" }
    ];
    const selected = selectSpeechVoice(voices, "zh-CN");
    assert.equal(selected.voice.name, "Tingting");
    assert.equal(selected.fallbackLabel, null);
    assert.equal(selected.profile.buttonText, "Play Mandarin");

    const hkOnly = selectSpeechVoice([{ name: "Sinji", lang: "zh-HK" }], "zh-CN");
    assert.equal(hkOnly.voice, null);
});

test("speech voice selection prefers Slovak and falls back to Czech", () => {
    const withSlovak = selectSpeechVoice(
        [
            { name: "Zuzana", lang: "cs-CZ" },
            { name: "Laura", lang: "sk-SK" }
        ],
        "sk-SK"
    );
    assert.equal(withSlovak.voice.name, "Laura");
    assert.equal(withSlovak.fallbackLabel, null);
    assert.equal(withSlovak.profile.buttonText, "Play Slovak");

    const czechOnly = selectSpeechVoice(
        [{ name: "Zuzana", lang: "cs_CZ" }],
        "sk-SK"
    );
    assert.equal(czechOnly.voice.name, "Zuzana");
    assert.equal(czechOnly.fallbackLabel, "Czech");

    const none = selectSpeechVoice([{ name: "Samantha", lang: "en-US" }], "sk-SK");
    assert.equal(none.voice, null);
    assert.match(none.profile.missingMessage, /Slovak or Czech/);
});

test("speech voice selection matches Cantonese voices", () => {
    const selected = selectSpeechVoice(
        [{ name: "Sinji", lang: "zh_HK" }],
        "yue-HK"
    );
    assert.equal(selected.voice.name, "Sinji");
    assert.equal(speechLanguageProfile("yue-HK").buttonText, "Play Cantonese");
});

test("different books use separate durable PDF outboxes", () => {
    const storage = new MemoryStorage();
    const firstBook = new DurableOutbox(
        storage,
        "current_book:book-one",
        undefined,
        "pdf_outbox_v3"
    );
    const secondBook = new DurableOutbox(
        storage,
        "current_book:book-two",
        undefined,
        "pdf_outbox_v3"
    );
    firstBook.enqueue({
        event_id: "book-one-event",
        stream_id: "current_book",
        book_id: "book-one",
        action: "complete",
        pdf_id: "chapter_001.pdf",
        occurred_at: "2026-08-30T02:00:00Z"
    });

    assert.equal(firstBook.events().length, 1);
    assert.deepEqual(secondBook.events(), []);
});
