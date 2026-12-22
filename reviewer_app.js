"use strict";

const searchParams = new URLSearchParams(window.location.search);
const deckParam = searchParams.get("deck");
const programParam = searchParams.get("program");
const deckId = deckParam && deckParam.toUpperCase() !== "NONE"
    ? deckParam
    : null;
const programId = programParam && programParam.toUpperCase() !== "NONE"
    ? programParam
    : null;
const sessionId = programId ? `program:${programId}` : deckId;
const ratingNames = { 1: "again", 2: "hard", 3: "good", 4: "easy" };
const SYNC_POLL_MS = 60 * 1000;
const RATING_UNDO_MS = 10 * 1000;
let snapshotCards = [];
let cards = [];
let candidates = [];
let outbox = null;
let candidateOutbox = null;
let waitTimer = null;
let undoTimer = null;
let syncInFlight = false;
let candidateSyncInFlight = false;
let syncFailed = false;
let currentSpeech = null;

if (!sessionId) {
    loadDeckIndex();
} else {
    outbox = new ReviewerState.DurableOutbox(
        localStorage,
        sessionId,
        undefined,
        programId ? "anki_program_outbox_v1" : "anki_outbox_v2",
        ReviewerState.ANKI_RETRY_DELAYS_MS
    );
    if (programId) {
        candidateOutbox = new ReviewerState.DurableOutbox(
            localStorage,
            programId,
            undefined,
            "vocabulary_candidate_outbox_v1"
        );
    }
    loadDeck();
    setInterval(loadDeck, 60000);
    setInterval(() => flushPendingSync(), SYNC_POLL_MS);
    if (programId) setInterval(() => flushCandidateSync(), SYNC_POLL_MS);
}

async function loadDeckIndex() {
    try {
        const response = await fetch(`config.json?t=${Date.now()}`, {
            cache: "no-store"
        });
        if (!response.ok) throw new Error("Configuration not found");
        const config = await response.json();
        const programs = Object.entries(config.programs || {})
            .filter(([, program]) => program.enabled);
        const decks = Object.entries(config.streams || {})
            .filter(([, stream]) => stream.type === "anki_deck");
        const list = document.getElementById("deckList");
        const programLinks = programs.map(([id, program]) => {
            const link = document.createElement("a");
            link.className = "reader-link";
            link.href = `reviewer.html?program=${encodeURIComponent(id)}`;
            link.textContent = program.feed_title || id;
            const detail = document.createElement("span");
            detail.textContent = "Combined vocabulary and sentence review";
            link.appendChild(detail);
            return link;
        });
        const deckLinks = decks.map(([id, stream]) => {
            const link = document.createElement("a");
            link.className = "reader-link";
            link.href = `reviewer.html?deck=${encodeURIComponent(id)}`;
            link.textContent = stream.feed_title || id;
            const detail = document.createElement("span");
            detail.textContent = `${stream.new_cards_per_day || 0} new cards per day`;
            link.appendChild(detail);
            return link;
        });
        list.replaceChildren(...programLinks, ...deckLinks);
        if (!programLinks.length && !deckLinks.length) {
            list.innerHTML = '<p class="muted">No Anki decks configured.</p>';
        }
        showScreen("homeScreen");
    } catch (error) {
        document.getElementById("loadingScreen").innerHTML =
            `<p class="error">Error loading deck list: ${error.message}</p>`;
    }
}

async function loadDeck() {
    try {
        const snapshotPath = programId
            ? `cards/${programId}_program.json`
            : `cards/${deckId}_deck.json`;
        const response = await fetch(`${snapshotPath}?t=${Date.now()}`, {
            cache: "no-store"
        });
        if (!response.ok) throw new Error("Review session file not found");
        const data = await response.json();
        document.documentElement.style.setProperty(
            "--front-text-scale",
            String(data.front_text_scale || 1)
        );
        document.getElementById("deckTitle").innerText =
            data.title || programId || deckId;
        outbox.acknowledge(data.processed_event_ids);
        syncFailed = false;
        snapshotCards = data.cards;
        cards = ReviewerState.reconcileCards(snapshotCards, outbox.events());
        if (programId) await loadCandidates();
        renderNextCard();
        updateSyncUi();
        flushPendingSync();
    } catch (error) {
        if (!cards.length) {
            document.getElementById("loadingScreen").innerHTML =
                `<p class="error">Error loading deck: ${error.message}</p>`;
        }
    }
}

async function loadCandidates() {
    const response = await fetch(
        `cards/${programId}_candidates.json?t=${Date.now()}`,
        { cache: "no-store" }
    );
    if (!response.ok) throw new Error("Vocabulary candidate file not found");
    const data = await response.json();
    candidateOutbox.acknowledge(data.processed_event_ids);
    candidates = ReviewerState.reconcileVocabularyCandidates(
        data.candidates,
        candidateOutbox.events()
    );
    updateCandidateButtons();
    updateSyncUi();
    flushCandidateSync();
}

function updateCandidateButtons() {
    const label = `Review vocabulary candidates (${candidates.length})`;
    ["candidateBtn", "finishCandidateBtn"].forEach(id => {
        const button = document.getElementById(id);
        button.innerText = label;
        button.style.display = programId && candidates.length ? "block" : "none";
    });
}

function showScreen(id) {
    stopDeviceSpeech();
    document.getElementById("speechStatus").textContent = "";
    document.querySelectorAll(".screen").forEach(
        screen => screen.classList.remove("active")
    );
    document.getElementById(id).classList.add("active");
}

function availableTime(card) {
    const parsed = Date.parse(card.available_at);
    return Number.isNaN(parsed) ? 0 : parsed;
}

function renderNextCard() {
    clearTimeout(waitTimer);
    if (!cards.length) {
        showCompletion("All Caught Up!", "No cards are currently due.");
        return;
    }

    const now = Date.now();
    const readyIndex = cards.findIndex(card => availableTime(card) <= now);
    if (readyIndex < 0) {
        const nextTime = Math.min(...cards.map(availableTime));
        const seconds = Math.max(1, Math.ceil((nextTime - now) / 1000));
        showCompletion(
            "Waiting for Again",
            `The next card returns in ${Math.ceil(seconds / 60)} minute(s).`
        );
        waitTimer = setTimeout(renderNextCard, Math.min(seconds * 1000, 30000));
        return;
    }

    if (readyIndex > 0) {
        cards.unshift(cards.splice(readyIndex, 1)[0]);
    }
    const card = cards[0];
    document.documentElement.style.setProperty(
        "--front-text-scale",
        String(card.front_text_scale || 1)
    );
    showScreen("reviewScreen");
    document.getElementById("progress").innerText = `${cards.length} remaining`;
    document.getElementById("answerBox").style.display = "none";
    document.getElementById("showBtn").style.display = "block";
    document.getElementById("gradeGrid").style.display = "none";
    document.getElementById("frontText").innerText = card.front.text || "";
    document.getElementById("backText").innerText = card.back.text || "";
    document.getElementById("backNotes").innerText = card.back.notes || "";
    renderExampleSentence(card.back.example_sentence || null);
    renderCharacterLinks(card.character_links || []);
    renderMedia("front", card.front);
    renderMedia("back", card.back);

    const previews = card.schedule_previews || {};
    ["again", "hard", "good", "easy"].forEach((rating, index) => {
        document.getElementById(`int-${index + 1}`).innerText =
            previews[rating] || (rating === "again" ? "10m" : "");
    });
}

function renderExampleSentence(example) {
    const container = document.getElementById("exampleSentence");
    const body = document.getElementById("exampleSentenceBody");
    const toggleBtn = document.getElementById("exampleSentenceBtn");
    const audioBtn = document.getElementById("exampleSentenceAudioBtn");
    body.style.display = "none";
    toggleBtn.textContent = "Show example sentence";
    if (!example || !example.text) {
        container.style.display = "none";
        return;
    }
    container.style.display = "block";
    document.getElementById("exampleSentenceText").innerText = example.text;
    const transliteration = document.getElementById("exampleSentenceTransliteration");
    transliteration.innerText = example.transliteration || "";
    transliteration.style.display = example.transliteration ? "block" : "none";
    const translation = document.getElementById("exampleSentenceTranslation");
    translation.innerText = example.translation || "";
    translation.style.display = example.translation ? "block" : "none";
    const speech = ReviewerState.getSpeechSpec(example);
    audioBtn.style.display = speech ? "inline-block" : "none";
    audioBtn.textContent = speech
        ? ReviewerState.speechLanguageProfile(speech.lang).buttonText
        : "Play Audio";
    if (speech && window.speechSynthesis) {
        window.speechSynthesis.getVoices();
    }
}

function toggleExampleSentence() {
    const body = document.getElementById("exampleSentenceBody");
    const toggleBtn = document.getElementById("exampleSentenceBtn");
    const expanded = body.style.display === "block";
    body.style.display = expanded ? "none" : "block";
    toggleBtn.textContent = expanded ? "Show example sentence" : "Hide example sentence";
}

function playExampleSentence() {
    const speech = ReviewerState.getSpeechSpec(cards[0]?.back?.example_sentence);
    if (speech) playDeviceSpeech(speech);
}

function renderCharacterLinks(links) {
    const container = document.getElementById("characterLinks");
    container.replaceChildren();
    container.style.display = links.length ? "block" : "none";
    if (!links.length) return;

    const label = document.createElement("div");
    label.className = "character-links-label";
    label.innerText = "Character origins";
    container.appendChild(label);

    links.forEach(link => {
        const anchor = document.createElement("a");
        anchor.className = "character-link";
        anchor.href = link.url;
        anchor.target = "_blank";
        anchor.rel = "noopener noreferrer";
        anchor.innerText = link.character;
        container.appendChild(anchor);
    });
}

function renderMedia(side, content) {
    const image = document.getElementById(`${side}Image`);
    image.style.display = content.image ? "block" : "none";
    if (content.image) image.src = content.image;
    const audioButton = document.getElementById(`${side}AudioBtn`);
    const speech = ReviewerState.getSpeechSpec(content);
    audioButton.style.display = content.audio || speech ? "inline-block" : "none";
    audioButton.textContent = speech
        ? ReviewerState.speechLanguageProfile(speech.lang).buttonText
        : "Play Audio";
    if (speech && window.speechSynthesis) window.speechSynthesis.getVoices();
    if (content.audio) document.getElementById(`${side}Audio`).src = content.audio;
}

function showCompletion(title, message) {
    showScreen("finishScreen");
    document.getElementById("finishTitle").innerText = title;
    document.getElementById("finishMessage").innerText = message;
    updateSyncUi();
}

function showCandidateReview() {
    if (!programId || !candidates.length) {
        returnToReview();
        return;
    }
    const candidate = candidates[0];
    document.getElementById("candidateProgress").innerText =
        `${candidates.length} pending`;
    document.getElementById("candidateWord").innerText =
        candidate.surface_form || "";
    document.getElementById("candidateTranslation").innerText =
        candidate.translation || "";
    document.getElementById("candidatePronunciation").innerText =
        candidate.pronunciation || "";
    document.getElementById("candidateObserved").innerText =
        candidate.observed_form
            ? `Observed form: ${candidate.observed_form}`
            : "";
    document.getElementById("candidateContext").innerText =
        candidate.source_sentence_text || "";
    showScreen("candidateScreen");
}

function returnToReview() {
    renderNextCard();
}

function decideCandidate(action) {
    if (!candidates.length) return;
    const candidate = candidates.shift();
    candidateOutbox.enqueue(
        ReviewerState.createVocabularyCandidateEvent(
            programId,
            candidate.id,
            action,
            new Date().toISOString(),
            createEventId()
        )
    );
    updateSyncUi();
    updateCandidateButtons();
    if (candidates.length) {
        showCandidateReview();
    } else {
        returnToReview();
    }
    flushCandidateSync();
}

function showAnswer(playBackAudio = true) {
    document.getElementById("answerBox").style.display = "block";
    document.getElementById("showBtn").style.display = "none";
    document.getElementById("gradeGrid").style.display = "grid";
    if (playBackAudio && cards[0].back.audio) playAudio("backAudio");
}

function playAudio(elementId) {
    const side = elementId === "frontAudio" ? "front" : elementId === "backAudio" ? "back" : null;
    const speech = side ? ReviewerState.getSpeechSpec(cards[0]?.[side]) : null;
    if (speech) {
        playDeviceSpeech(speech);
        return;
    }
    const audio = document.getElementById(elementId);
    if (audio && audio.src) audio.play().catch(() => {});
}

function stopDeviceSpeech() {
    if (!currentSpeech) return;
    currentSpeech = null;
    window.speechSynthesis.cancel();
}

window.addEventListener("pagehide", stopDeviceSpeech);

function playDeviceSpeech(spec) {
    stopDeviceSpeech();
    const status = document.getElementById("speechStatus");
    const synth = window.speechSynthesis;
    if (!synth || !window.SpeechSynthesisUtterance) {
        status.textContent = "Speech playback is unavailable here. Try opening this card in Safari.";
        return;
    }
    const { voice, fallbackLabel, profile } = ReviewerState.selectSpeechVoice(
        synth.getVoices(),
        spec.lang
    );
    if (!voice) {
        status.textContent = profile.missingMessage;
        return;
    }
    const speech = new SpeechSynthesisUtterance(spec.text);
    speech.voice = voice;
    speech.lang = voice.lang;
    currentSpeech = speech;
    status.textContent = fallbackLabel ? `Using ${fallbackLabel} voice.` : "";
    speech.onerror = () => {
        if (currentSpeech !== speech) return;
        currentSpeech = null;
        status.textContent = `${profile.label} playback failed. Tap Play again or try Safari.`;
    };
    speech.onend = () => {
        if (currentSpeech === speech) currentSpeech = null;
    };
    synth.speak(speech);
}

function createEventId() {
    if (crypto.randomUUID) return crypto.randomUUID();
    return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function gradeCard(grade) {
    const card = cards[0];
    const rating = ratingNames[grade];
    const reviewedAt = new Date().toISOString();
    outbox.enqueue(
        ReviewerState.createReviewEvent(
            card.deck_id || deckId,
            card.id,
            rating,
            reviewedAt,
            createEventId()
        ),
        RATING_UNDO_MS
    );

    cards.shift();
    if (rating === "again") {
        cards.push({
            ...card,
            available_at: new Date(
                Date.parse(reviewedAt) + 10 * 60 * 1000
            ).toISOString()
        });
    }
    renderNextCard();
    updateSyncUi();
}

function updateUndoUi() {
    clearTimeout(undoTimer);
    const latest = outbox.latestUndoable();
    const controls = document.getElementById("undoRating");
    controls.hidden = !latest;
    if (latest) {
        controls.querySelector("button").dataset.eventId = latest.event.event_id;
        undoTimer = setTimeout(updateUndoUi, latest.send_after - Date.now());
    }
}

function undoLastRating(eventId) {
    const latest = outbox.latestUndoable();
    if (!latest || !outbox.cancelDeferred(eventId)) {
        updateSyncUi();
        return;
    }
    cards = ReviewerState.reconcileCards(snapshotCards, outbox.events());
    const { card_id, deck_id } = latest.event;
    const restoredIndex = cards.findIndex(card =>
        card.id === card_id && (card.deck_id || deckId) === deck_id
    );
    const restored = restoredIndex >= 0 && availableTime(cards[restoredIndex]) <= Date.now();
    if (restored) cards.unshift(cards.splice(restoredIndex, 1)[0]);
    renderNextCard();
    if (restored) showAnswer(false);
    updateSyncUi();
}

function getPAT() {
    const token = localStorage.getItem("feeeed_pat");
    if (!token) document.getElementById("patModal").style.display = "flex";
    return token;
}

function savePATFromModal() {
    const input = document.getElementById("patInput");
    if (!input.value.trim()) return;
    localStorage.setItem("feeeed_pat", input.value.trim());
    input.value = "";
    document.getElementById("patModal").style.display = "none";
    flushPendingSync(true);
    if (programId) flushCandidateSync(true);
}

function updateSyncUi() {
    if (!outbox) return;
    updateUndoUi();
    const pendingCount = outbox.pendingCount()
        + (candidateOutbox ? candidateOutbox.pendingCount() : 0);
    const unattempted = outbox.hasUnattempted()
        || Boolean(candidateOutbox && candidateOutbox.hasUnattempted());
    const sending = syncInFlight || candidateSyncInFlight;
    let label = "Synced";
    let stateClass = "sync-confirmed";
    let status = "All changes confirmed.";

    if (sending) {
        label = "Sending...";
        stateClass = "sync-waiting";
        status = `${pendingCount} change(s) are being sent to GitHub.`;
    } else if (syncFailed) {
        label = "Retry Sync";
        stateClass = "sync-error";
        status = "Sync failed. Your changes remain saved on this device.";
    } else if (pendingCount && unattempted) {
        label = `Sync (${pendingCount})`;
        stateClass = "sync-ready";
        status = `${pendingCount} change(s) saved on this device.`;
    } else if (pendingCount) {
        label = `Waiting... (${pendingCount})`;
        stateClass = "sync-waiting";
        status = "Sent to GitHub; waiting for the updated snapshot.";
    }

    document.querySelectorAll(".sync-btn").forEach(button => {
        button.textContent = label;
        button.classList.remove(
            "sync-ready",
            "sync-waiting",
            "sync-confirmed",
            "sync-error"
        );
        button.classList.add(stateClass);
        button.disabled = sending;
    });
    const statusElement = document.getElementById("syncStatus");
    if (statusElement) statusElement.innerText = status;
}

async function flushProgramEvents(events, token) {
    const eventIds = events.map(event => event.event_id);
    outbox.markAttempt(eventIds);
    syncInFlight = true;
    syncFailed = false;
    updateSyncUi();
    let failedEventIds = eventIds;
    try {
        for (const [targetDeckId, deckEvents] of
            ReviewerState.groupReviewEventsByDeck(events)) {
            failedEventIds = deckEvents.map(event => event.event_id);
            const response = await fetch(
                "https://api.github.com/repos/chiin/feeeed/dispatches",
                {
                    method: "POST",
                    headers: {
                        "Accept": "application/vnd.github+json",
                        "Authorization": `Bearer ${token}`,
                        "Content-Type": "application/json"
                    },
                    body: JSON.stringify({
                        event_type: "anki_review",
                        client_payload: {
                            deck_id: targetDeckId,
                            events: deckEvents
                        }
                    }),
                    keepalive: true
                }
            );
            if (!response.ok) {
                if (response.status === 401) {
                    localStorage.removeItem("feeeed_pat");
                    alert("Invalid GitHub Token. Please re-enter your PAT.");
                    getPAT();
                }
                throw new Error(`GitHub API returned ${response.status}`);
            }
        }
        document.getElementById("syncStatus").innerText =
            "Events accepted; waiting for GitHub Pages to publish.";
    } catch (error) {
        outbox.markFailed(failedEventIds);
        syncFailed = true;
        console.error("[Feeeeed Sync]", error);
        document.getElementById("syncStatus").innerText =
            "Sync failed. The durable outbox will retry.";
    } finally {
        syncInFlight = false;
        updateSyncUi();
    }
}

async function flushPendingSync(force = false) {
    if (syncInFlight) return;
    const events = outbox.retryable(force);
    if (!events.length) {
        updateSyncUi();
        return;
    }
    const token = getPAT();
    if (!token) return;
    if (programId) {
        await flushProgramEvents(events, token);
        return;
    }

    const eventIds = events.map(event => event.event_id);
    outbox.markAttempt(eventIds);
    syncInFlight = true;
    syncFailed = false;
    updateSyncUi();
    try {
        const response = await fetch(
            "https://api.github.com/repos/chiin/feeeed/dispatches",
            {
                method: "POST",
                headers: {
                    "Accept": "application/vnd.github+json",
                    "Authorization": `Bearer ${token}`,
                    "Content-Type": "application/json"
                },
                body: JSON.stringify({
                    event_type: "anki_review",
                    client_payload: { deck_id: deckId, events }
                }),
                keepalive: true
            }
        );
        if (!response.ok) {
            if (response.status === 401) {
                localStorage.removeItem("feeeed_pat");
                alert("Invalid GitHub Token. Please re-enter your PAT.");
                getPAT();
            }
            throw new Error(`GitHub API returned ${response.status}`);
        }
        document.getElementById("syncStatus").innerText =
            "Events accepted; waiting for GitHub Pages to publish.";
    } catch (error) {
        outbox.markFailed(eventIds);
        syncFailed = true;
        console.error("[Feeeeed Sync]", error);
        document.getElementById("syncStatus").innerText =
            "Sync failed. The durable outbox will retry.";
    } finally {
        syncInFlight = false;
        updateSyncUi();
    }
}

async function flushCandidateSync(force = false) {
    if (!candidateOutbox || candidateSyncInFlight) return;
    const events = candidateOutbox.retryable(force);
    if (!events.length) return;
    const token = getPAT();
    if (!token) return;
    const eventIds = events.map(event => event.event_id);
    candidateOutbox.markAttempt(eventIds);
    candidateSyncInFlight = true;
    syncFailed = false;
    updateSyncUi();
    try {
        for (const event of events) {
            const response = await fetch(
                "https://api.github.com/repos/chiin/feeeed/dispatches",
                {
                    method: "POST",
                    headers: {
                        "Accept": "application/vnd.github+json",
                        "Authorization": "Bearer " + token,
                        "Content-Type": "application/json"
                    },
                    body: JSON.stringify({
                        event_type: "vocabulary_candidate",
                        client_payload: event
                    }),
                    keepalive: true
                }
            );
            if (!response.ok) {
                if (response.status === 401) {
                    localStorage.removeItem("feeeed_pat");
                    alert("Invalid GitHub Token. Please re-enter your PAT.");
                    getPAT();
                }
                throw new Error(`GitHub API returned ${response.status}`);
            }
        }
        document.getElementById("syncStatus").innerText =
            "Candidate decisions accepted; waiting for GitHub Pages to publish.";
    } catch (error) {
        candidateOutbox.markFailed(eventIds);
        syncFailed = true;
        console.error("[Feeeeed Candidate Sync]", error);
        document.getElementById("syncStatus").innerText =
            "Candidate sync failed. The durable outbox will retry.";
    } finally {
        candidateSyncInFlight = false;
        updateSyncUi();
    }
}

function syncWithGitHub() {
    syncFailed = false;
    updateSyncUi();
    flushPendingSync(true);
    if (programId) flushCandidateSync(true);
}

document.addEventListener("visibilitychange", () => {
    if (outbox && document.visibilityState === "hidden") {
        flushPendingSync();
        if (programId) flushCandidateSync();
    }
});
