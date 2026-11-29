import csv
import json
import os
import random
import sys
import tempfile
from datetime import datetime, timezone, timedelta
from pathlib import Path
from urllib.parse import quote
from feedgen.feed import FeedGenerator
from anki_scheduler import (
    FSRSScheduler,
    apply_review_events,
    build_deck_snapshot,
    ensure_daily_batch,
)
from pdf_scheduler import (
    apply_completion_events,
    apply_continuation_events,
    apply_open_events,
    build_snapshot as build_pdf_snapshot,
    collect_due_reminders,
    migrate_history as migrate_pdf_history,
    release_if_due,
)
from sentence_program import (
    apply_vocabulary_candidate_event,
    apply_sentence_review_results,
    approved_vocabulary_cards,
    build_candidate_snapshot,
    build_combined_snapshot,
    controls_source_new_cards,
    eligible_source_word_ids,
    example_sentences_by_word_id,
    load_sentence_content,
    prepare_sentence_program,
    prune_sentence_audio,
    reconcile_sentence_audio,
    save_sentence_content,
    sentence_cards,
    resolve_sentence_content_path,
)
from state_store import StateStore

CONFIG_PATH = Path("config.json")
LEGACY_HISTORY_PATH = Path("history.json")
CARDS_DIR = Path("cards")
BASE_URL = "https://chiin.github.io/feeeed"
HAN_CODEPOINT_RANGES = (
    (0x3400, 0x4DBF),
    (0x4E00, 0x9FFF),
    (0xF900, 0xFAFF),
    (0x20000, 0x2EBEF),
    (0x2F800, 0x2FA1F),
    (0x30000, 0x323AF),
)

# Leitner Box Intervals (in days)
BOX_INTERVALS = {1: 1, 2: 3, 3: 7, 4: 14, 5: 30}
    

def load_json(path: Path) -> dict:
    if path.exists():
        with open(path, mode="r", encoding="utf-8") as f:
            return json.load(f)
    return {}

def save_json(path: Path, data: dict):
    with open(path, mode="w", encoding="utf-8") as f:
        json.dump(data, f, indent=2)

# --- DISPATCH PAYLOAD DETECTOR ---

def get_dispatch_payload() -> dict:
    """Reads payload if workflow was triggered by a repository_dispatch event."""
    event_path = os.environ.get("GITHUB_EVENT_PATH")
    if event_path and os.path.exists(event_path):
        try:
            with open(event_path, "r", encoding="utf-8") as f:
                event_data = json.load(f)
                payload = event_data.get("client_payload", {})
                if not isinstance(payload, dict):
                    raise ValueError("client_payload must be an object")
                normalized = dict(payload)
                normalized.setdefault(
                    "event_type",
                    event_data.get("action") or event_data.get("event_type"),
                )
                return normalized
        except (OSError, ValueError, json.JSONDecodeError) as e:
            print(f"Error reading event dispatch payload: {e}")
    return {}

# --- HTML CARD GENERATORS ---

def create_flashcard_html(stream_key: str, card: dict, box: int) -> str:
    CARDS_DIR.mkdir(exist_ok=True)
    filename = f"{stream_key}-{card['id']}.html"
    filepath = CARDS_DIR / filename

    html_content = f"""<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
    <title>Flashcard: {card['prompt']}</title>
    <style>
        * {{ box-sizing: border-box; }}
        body {{ font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; display: flex; justify-content: center; align-items: center; min-height: 100vh; background-color: #1c1c1e; color: white; margin: 0; padding: 20px; }}
        .card {{ background: #2c2c2e; border-radius: 16px; box-shadow: 0 10px 30px rgba(0,0,0,0.5); padding: 28px; max-width: 420px; width: 100%; text-align: center; border: 1px solid #3a3a3c; }}
        .box-badge {{ display: inline-block; background: #3a3a3c; color: #0a84ff; font-size: 0.8rem; font-weight: 700; padding: 4px 10px; border-radius: 12px; margin-bottom: 16px; text-transform: uppercase; letter-spacing: 0.5px; }}
        .question {{ font-size: 1.35rem; font-weight: 600; color: #ffffff; margin-bottom: 24px; line-height: 1.4; }}
        .btn {{ background-color: #0a84ff; color: white; border: none; padding: 12px 24px; font-size: 1rem; font-weight: 600; border-radius: 10px; cursor: pointer; transition: opacity 0.2s; width: 100%; }}
        .btn:disabled {{ opacity: 0.5; cursor: not-allowed; }}
        .answer-box {{ display: none; margin-top: 24px; padding-top: 20px; border-top: 1px dashed #48484a; }}
        .answer {{ font-size: 1.25rem; color: #30d158; font-weight: 600; margin-bottom: 24px; }}
        .controls {{ display: flex; gap: 12px; margin-top: 16px; }}
        .btn-fail {{ background-color: #ff453a; flex: 1; }}
        .btn-pass {{ background-color: #30d158; color: #000; flex: 1; }}
        .status-msg {{ display: none; margin-top: 16px; font-size: 0.95rem; font-weight: 500; color: #8e8e93; }}
    </style>
</head>
<body>
    <div class="card">
        <div class="box-badge">Leitner Box {box}</div>
        <div class="question">{card['prompt']}</div>
        
        <button id="showBtn" class="btn" onclick="revealAnswer()">Show Answer</button>
        
        <div id="answerBox" class="answer-box">
            <div class="answer">{card['answer']}</div>
            <div id="controls" class="controls">
                <button id="failBtn" class="btn btn-fail" onclick="gradeCard('incorrect')">❌ Incorrect</button>
                <button id="passBtn" class="btn btn-pass" onclick="gradeCard('correct')">✅ Correct</button>
            </div>
        </div>
        
        <div id="statusMsg" class="status-msg"></div>
    </div>

    <script>
    function revealAnswer() {{
        document.getElementById('answerBox').style.display = 'block';
        document.getElementById('showBtn').style.display = 'none';
    }}

    function getPAT() {{
        let token = localStorage.getItem("feeeed_pat");
        if (!token) {{
            token = prompt("Enter your GitHub PAT (saved on your device):");
            if (token) {{
                token = token.trim();
                localStorage.setItem("feeeed_pat", token);
            }}
        }}
        return token;
    }}

    async function gradeCard(grade) {{
        const failBtn = document.getElementById('failBtn');
        const passBtn = document.getElementById('passBtn');
        const statusMsg = document.getElementById('statusMsg');

        failBtn.disabled = true;
        passBtn.disabled = true;
        statusMsg.innerText = "Saving grade...";
        statusMsg.style.display = 'block';

        const TOKEN = getPAT();
        if (!TOKEN) {{
            statusMsg.innerText = "PAT required to submit.";
            failBtn.disabled = false;
            passBtn.disabled = false;
            return;
        }}

        try {{
            const response = await fetch("https://api.github.com/repos/chiin/feeeed/dispatches", {{
                method: "POST",
                headers: {{
                    "Accept": "application/vnd.github+json",
                    "Authorization": `Bearer ${{TOKEN}}`,
                    "Content-Type": "application/json"
                }},
                body: JSON.stringify({{
                    event_type: "flashcard_grade",
                    client_payload: {{
                        stream: "{stream_key}",
                        card_id: "{card['id']}",
                        grade: grade
                    }}
                }})
            }});

            if (response.ok) {{
                document.getElementById('controls').style.display = 'none';
                statusMsg.innerText = grade === 'correct' 
                    ? "✅ Marked Correct! Moved to next Leitner box." 
                    : "❌ Marked Incorrect. Reset to Box 1 for tomorrow.";
                statusMsg.style.color = grade === 'correct' ? '#30d158' : '#ff453a';
            }} else if (response.status === 401) {{
                alert("Invalid PAT. Clearing saved token.");
                localStorage.removeItem("feeeed_pat");
                statusMsg.innerText = "Invalid PAT. Tap button again.";
                failBtn.disabled = false;
                passBtn.disabled = false;
            }} else {{
                statusMsg.innerText = "Error saving grade (" + response.status + ")";
                failBtn.disabled = false;
                passBtn.disabled = false;
            }}
        }} catch (err) {{
            statusMsg.innerText = "Network error. Check connection.";
            failBtn.disabled = false;
            passBtn.disabled = false;
        }}
    }}
    </script>
</body>
</html>"""

    with open(filepath, "w", encoding="utf-8") as f:
        f.write(html_content)

    return f"{BASE_URL}/cards/{filename}"


def create_book_reader_html(stream_key: str, chapter_title: str, pdf_url: str) -> str:
    CARDS_DIR.mkdir(exist_ok=True)
    filename = f"{stream_key}-{chapter_title}.html"
    filepath = CARDS_DIR / filename

    html_content = f"""<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
    <title>{chapter_title}</title>
    <script src="https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js"></script>
    <style>
        * {{ box-sizing: border-box; }}
        body {{ margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, sans-serif; background: #1c1c1e; color: white; }}
        .header {{ position: sticky; top: 0; z-index: 100; display: flex; justify-content: space-between; align-items: center; padding: 12px 16px; background: #2c2c2e; border-bottom: 1px solid #3a3a3c; height: 55px; }}
        .title {{ font-weight: 600; font-size: 0.95rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 60%; }}
        .btn {{ background-color: #30d158; color: #000; border: none; padding: 8px 14px; font-weight: 600; border-radius: 8px; cursor: pointer; font-size: 0.85rem; }}
        .btn:disabled {{ background-color: #636366; color: #8e8e93; cursor: not-allowed; }}
        .pdf-container {{ padding: 10px; width: 100%; max-width: 800px; margin: 0 auto; min-height: 100vh; }}
        canvas {{ width: 100% !important; height: auto !important; margin-bottom: 12px; border-radius: 6px; box-shadow: 0 4px 12px rgba(0,0,0,0.5); }}
        .loading {{ text-align: center; padding: 40px; color: #8e8e93; font-size: 0.9rem; }}
    </style>
</head>
<body>
    <div class="header">
        <div class="title">{chapter_title}</div>
        <button id="finishBtn" class="btn" onclick="markFinished()">Finished Chapter ✓</button>
    </div>

    <div id="loading" class="loading">Loading PDF chapter...</div>
    <div id="pdf-viewer" class="pdf-container"></div>

    <script>
    pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

    pdfjsLib.getDocument('{pdf_url}').promise.then(pdf => {{
        document.getElementById('loading').style.display = 'none';
        const viewer = document.getElementById('pdf-viewer');
        
        for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {{
            pdf.getPage(pageNum).then(page => {{
                const viewport = page.getViewport({{ scale: 2.0 }});
                const canvas = document.createElement('canvas');
                const context = canvas.getContext('2d');
                canvas.height = viewport.height;
                canvas.width = viewport.width;
                
                viewer.appendChild(canvas);

                page.render({{
                    canvasContext: context,
                    viewport: viewport
                }});
            }});
        }}
    }}).catch(err => {{
        document.getElementById('loading').innerText = 'Failed to load PDF: ' + err.message;
    }});

    function getPAT() {{
        let token = localStorage.getItem("feeeed_pat");
        if (!token) {{
            token = prompt("Enter your GitHub PAT (saved on your device):");
            if (token) {{
                token = token.trim();
                localStorage.setItem("feeeed_pat", token);
            }}
        }}
        return token;
    }}

    async function markFinished() {{
        const btn = document.getElementById('finishBtn');
        btn.innerText = "Updating...";
        btn.disabled = true;

        const TOKEN = getPAT();
        if (!TOKEN) {{
            btn.innerText = "PAT Required";
            btn.disabled = false;
            return;
        }}

        try {{
            const response = await fetch("https://api.github.com/repos/chiin/feeeed/dispatches", {{
                method: "POST",
                headers: {{
                    "Accept": "application/vnd.github+json",
                    "Authorization": `Bearer ${{TOKEN}}`,
                    "Content-Type": "application/json"
                }},
                body: JSON.stringify({{
                    event_type: "advance_chapter",
                    client_payload: {{ stream: "{stream_key}" }}
                }})
            }});

            if (response.ok) {{
                btn.innerText = "Done!";
                btn.style.backgroundColor = "#0a84ff";
                btn.style.color = "#ffffff";
            }} else if (response.status === 401) {{
                alert("Invalid PAT. Clearing saved token.");
                localStorage.removeItem("feeeed_pat");
                btn.innerText = "Invalid PAT. Try again.";
                btn.disabled = false;
            }} else {{
                btn.innerText = "Error (" + response.status + ")";
                btn.disabled = false;
            }}
        }} catch (err) {{
            btn.innerText = "Network Error";
            btn.disabled = false;
        }}
    }}
    </script>
</body>
</html>"""

    with open(filepath, "w", encoding="utf-8") as f:
        f.write(html_content)

    return f"{BASE_URL}/cards/{filename}"

# --- STREAM PROCESSORS ---

def process_flashcards(stream_key: str, stream_cfg: dict, stream_history: dict, fg, dispatch_payload: dict):
    csv_path = Path(stream_cfg["csv_file"])
    if not csv_path.exists():
        print(f"Warning: CSV file '{csv_path}' not found.")
        return

    cards_history = stream_history.setdefault("cards", {})

    # 1. Update Leitner score if this stream was triggered via flashcard grading
    if dispatch_payload.get("stream") == stream_key and "card_id" in dispatch_payload:
        card_id = dispatch_payload["card_id"]
        grade = dispatch_payload.get("grade", "correct")

        card_stat = cards_history.setdefault(card_id, {"box": 1})
        current_box = card_stat.get("box", 1)

        if grade == "correct":
            new_box = min(current_box + 1, 5)
        else:
            new_box = 1  # Reset back to Box 1 on error

        now_utc = datetime.now(timezone.utc)
        days_ahead = BOX_INTERVALS.get(new_box, 1)
        next_due = now_utc + timedelta(days=days_ahead)

        card_stat["box"] = new_box
        card_stat["last_reviewed"] = now_utc.isoformat()
        card_stat["next_due"] = next_due.isoformat()
        print(f"[{stream_key}] Rated '{card_id}' as '{grade}'. Box: {current_box} -> {new_box}. Next due in {days_ahead} days.")

    # 2. Read CSV cards
    cards = []
    with open(csv_path, mode="r", encoding="utf-8-sig") as f:
        for row in csv.DictReader(f):
            cards.append({"id": row["id"].strip(), "prompt": row["prompt"].strip(), "answer": row["answer"].strip()})

    # 3. Filter due cards (next_due <= now or unreviewed)
    now_iso = datetime.now(timezone.utc).isoformat()
    due_cards = []

    for card in cards:
        cid = card["id"]
        c_stat = cards_history.get(cid, {})
        next_due_iso = c_stat.get("next_due")

        if not next_due_iso or next_due_iso <= now_iso:
            due_cards.append(card)

    daily_n = stream_cfg.get("daily_n", 10)
    selected_cards = due_cards[:daily_n]
    pub_time = datetime.now(timezone.utc) - timedelta(minutes=10)

    for card in selected_cards:
        cid = card["id"]
        c_stat = cards_history.get(cid, {})
        box = c_stat.get("box", 1)

        card_web_url = create_flashcard_html(stream_key, card, box)
        item_guid = f"{stream_key}-{cid}"

        fe = fg.add_entry()
        fe.id(item_guid)
        fe.link(href=card_web_url)
        fe.title(f"[{stream_key.title()}] Box {box}")
        fe.description(f"Tap to review flashcard -> {card['prompt']}")
        fe.pubDate(pub_time)


def process_book_queue(stream_key: str, stream_cfg: dict, stream_history: dict, fg, dispatch_payload: dict):
    folder = Path(stream_cfg["folder"])
    if not folder.exists():
        return

    pdf_files = sorted(list(folder.glob("*.pdf")), key=lambda p: p.name.lower())
    if not pdf_files:
        return

    current_index = stream_history.get("current_index", 0)

    # Advance chapter if triggered via dispatch
    if dispatch_payload.get("stream") == stream_key and "card_id" not in dispatch_payload:
        print(f"Advancing stream '{stream_key}' to next chapter!")
        current_index += 1
        stream_history["current_index"] = current_index

    if current_index >= len(pdf_files):
        fe = fg.add_entry()
        fe.id(f"{stream_key}-completed")
        fe.title("🎉 All Done!")
        fe.description("You have completed this book! Upload a new folder of PDFs to start your next reading queue.")
        fe.link(href=f"{BASE_URL}/cards/{stream_key}-done.html")
        return

    active_pdf = pdf_files[current_index]
    pdf_url = f"{BASE_URL}/{folder.name}/{active_pdf.name}"

    card_web_url = create_book_reader_html(stream_key, active_pdf.stem, pdf_url)

    now_utc = datetime.now(timezone.utc)
    if stream_history.get("active_chapter_index") != current_index:
        stream_history["active_chapter_index"] = current_index
        stream_history["chapter_started_at"] = now_utc.isoformat()
    chapter_started_at = datetime.fromisoformat(
        stream_history["chapter_started_at"].replace("Z", "+00:00")
    )

    item_guid = f"{stream_key}-ch-{current_index:03d}"
    fe = fg.add_entry()
    fe.id(item_guid)
    fe.title(f"[{stream_cfg.get('feed_title', stream_key.title())}] {active_pdf.stem}")
    fe.link(href=card_web_url)
    fe.description(f"Tap to read chapter: {active_pdf.name}")
    fe.pubDate(chapter_started_at)
    fe.enclosure(url=pdf_url, length=str(active_pdf.stat().st_size), type="application/pdf")


def process_pdf_folder(
    stream_key: str,
    stream_cfg: dict,
    stream_history: dict,
    fg,
    base_url: str,
    dispatch_payload: dict | None = None,
    now: datetime | None = None,
):
    now = now or datetime.now(timezone.utc)
    dispatch_payload = dispatch_payload or {}
    is_current_book = stream_cfg.get("type") == "current_book"
    book_id = stream_cfg.get("book_id") if is_current_book else None
    if is_current_book and (not isinstance(book_id, str) or not book_id.strip()):
        raise ValueError(f"[{stream_key}] current_book requires a non-empty book_id.")
    if book_id is not None:
        book_id = book_id.strip()
    folder_path = Path(stream_cfg.get("folder", ""))
    if not folder_path.exists():
        print(f"[{stream_key}] Folder '{folder_path}' does not exist.")
        return

    cards_dir = Path("cards")
    cards_dir.mkdir(exist_ok=True)
    batch_json_path = cards_dir / f"{stream_key}_pdf_batch.json"
    legacy_snapshot = None
    if batch_json_path.exists():
        try:
            legacy_snapshot = load_json(batch_json_path)
        except (OSError, ValueError, json.JSONDecodeError) as error:
            print(f"[{stream_key}] Could not read legacy PDF batch: {error}")

    all_pdf_ids = [path.name for path in folder_path.glob("*.pdf")]
    strategy = (
        "sequential"
        if is_current_book
        else stream_cfg.get("strategy", "sequential")
    )
    batch_size = 1 if is_current_book else stream_cfg.get("batch_size", 5)
    migrate_pdf_history(
        stream_key, strategy, stream_history, now, legacy_snapshot, book_id
    )

    events = []
    if (
        dispatch_payload.get("event_type") == "pdf_batch_event"
        and dispatch_payload.get("stream_id") == stream_key
    ):
        raw_events = dispatch_payload.get("events", [])
        if isinstance(raw_events, list):
            events = raw_events
        else:
            print(f"[{stream_key}] Ignoring PDF dispatch: events must be a list.")
    elif (
        dispatch_payload.get("event_type") == "pdf_completed"
        and dispatch_payload.get("stream") == stream_key
        and dispatch_payload.get("pdf_id")
    ):
        events = [{
            "event_id": (
                f"legacy:{stream_key}:{dispatch_payload['pdf_id']}:"
                f"{now.date().isoformat()}"
            ),
            "stream_id": stream_key,
            "action": "complete",
            "pdf_id": dispatch_payload["pdf_id"],
            "occurred_at": now.isoformat(),
        }]

    open_result = apply_open_events(
        stream_key, stream_history, events, now, book_id
    )
    completion_result = apply_completion_events(
        stream_key, stream_history, events, now, book_id
    )
    continuation_requested = any(
        isinstance(event, dict) and event.get("action") == "continue"
        for event in events
    )
    current_batch = stream_history.get("daily_batch")
    force_today = bool(
        continuation_requested
        and current_batch
        and not current_batch["active_ids"]
    )
    released = release_if_due(
        stream_key,
        stream_history,
        all_pdf_ids,
        batch_size,
        now,
        force_today=force_today,
    )
    continuation_result = apply_continuation_events(
        stream_key,
        stream_history,
        events,
        all_pdf_ids,
        batch_size,
        now,
        book_id,
    )
    if events:
        print(
            f"[{stream_key}] Processed PDF events: "
            f"opens={open_result}, completions={completion_result}, "
            f"continuations={continuation_result}."
        )
    if released:
        print(f"[{stream_key}] Released HKT batch {stream_history['daily_batch']['id']}.")

    reminders = (
        []
        if is_current_book
        else collect_due_reminders(stream_key, stream_history, now)
    )
    compiled_payload = build_pdf_snapshot(
        stream_key,
        stream_cfg.get("feed_title", stream_key.title()),
        folder_path.name,
        base_url,
        stream_history,
        all_pdf_ids,
        batch_size,
        now,
        book_id,
    )
    save_json(batch_json_path, compiled_payload)

    web_reader_url = f"{base_url}/pdf_reader.html?stream={stream_key}"
    identity = f"{stream_key}-{book_id}" if book_id else stream_key

    if is_current_book:
        release_summary = compiled_payload["release_summary"]
        if not release_summary:
            return
        titles_summary = ", ".join(item["title"] for item in release_summary)
        fe = fg.add_entry()
        fe.id(f"{identity}-pdf-batch-{compiled_payload['batch_id']}")
        fe.title(
            f"[{stream_cfg.get('feed_title', stream_key.title())}] {titles_summary}"
        )
        fe.link(href=web_reader_url)
        fe.description(
            f"{len(release_summary)} PDFs released; "
            f"{len(compiled_payload['active'])} remaining."
        )
        fe.pubDate(
            datetime.fromisoformat(
                compiled_payload["released_at"].replace("Z", "+00:00")
            )
        )
        return

    for reminder in reversed(reminders):
        fe = fg.add_entry()
        fe.id(reminder["id"])
        fe.title(
            f"[{stream_cfg.get('feed_title', stream_key.title())}] "
            f"{reminder['title']}"
        )
        fe.link(href=web_reader_url)
        fe.description(
            f"Current PDF; {reminder['remaining']} remaining in today's batch."
        )
        fe.pubDate(
            datetime.fromisoformat(
                reminder["published_at"].replace("Z", "+00:00")
            )
        )

# --- MAIN CONTROLLER ---

def main():
    run_now = datetime.now(timezone.utc)
    config = load_json(CONFIG_PATH)
    state_store = StateStore(Path("."), LEGACY_HISTORY_PATH)
    streams = config.get("streams", {})
    dispatch_payload = get_dispatch_payload()
    if dispatch_payload:
        print(f"Triggered via dispatch with payload: {dispatch_payload}")

    stream_states = {
        stream_key: state_store.load_stream(
            stream_key, stream_cfg.get("state_file")
        )
        for stream_key, stream_cfg in streams.items()
    }
    preprocessed_anki_streams = set()
    dispatch_deck_id = dispatch_payload.get("deck_id")
    if (
        dispatch_payload.get("event_type") == "anki_review"
        and dispatch_deck_id in streams
        and streams[dispatch_deck_id].get("type") == "anki_deck"
    ):
        raw_events = dispatch_payload.get("events")
        if raw_events is None:
            raw_events = [dispatch_payload]
        if not isinstance(raw_events, list):
            print(
                f"[{dispatch_deck_id}] Ignoring Anki dispatch: "
                "events must be a list."
            )
        else:
            result = apply_review_events(
                dispatch_deck_id,
                stream_states[dispatch_deck_id],
                raw_events,
                run_now,
            )
            print(f"[{dispatch_deck_id}] Processed Anki reviews: {result}.")
            preprocessed_anki_streams.add(dispatch_deck_id)
    generated_card_overrides = {}
    gated_new_cards = {}
    example_sentences_by_stream = {}
    speech_language_by_stream = {}
    sentence_content_updates = {}
    sentence_content_programs = {}
    sentence_program_contexts = {}
    anki_snapshots = {}
    for program_id, program_cfg in config.get("programs", {}).items():
        if not program_cfg.get("enabled", False):
            continue
        source_stream_id = program_cfg.get("source_stream")
        sentence_stream_id = program_cfg.get("sentence_stream")
        if source_stream_id not in streams:
            raise ValueError(
                f"[{program_id}] unknown source stream: {source_stream_id}"
            )
        if sentence_stream_id not in streams:
            raise ValueError(
                f"[{program_id}] unknown sentence stream: {sentence_stream_id}"
            )
        source_cfg = streams[source_stream_id]
        if source_cfg.get("type") != "anki_deck":
            raise ValueError(
                f"[{program_id}] source stream must be an Anki deck"
            )
        content_path = resolve_sentence_content_path(
            Path("."), program_cfg.get("content_path")
        )
        content = load_sentence_content(content_path, program_id)
        program_state = state_store.load_program(
            program_id, program_cfg.get("program_state_file")
        )
        candidate_result = apply_vocabulary_candidate_event(
            program_id,
            program_state,
            dispatch_payload,
            run_now,
        )
        if any(candidate_result.values()):
            print(
                f"[{program_id}] Processed vocabulary candidate event: "
                f"{candidate_result}."
            )
        source_cards = [
            *approved_vocabulary_cards(program_state),
            *load_anki_cards(source_cfg, BASE_URL),
        ]
        generated_card_overrides[source_stream_id] = source_cards
        generation_state = state_store.load_generation(
            program_id, program_cfg.get("generation_state_file")
        )
        result = prepare_sentence_program(
            program_id,
            program_cfg,
            program_state,
            generation_state,
            content,
            source_cards,
            stream_states[source_stream_id],
            stream_states[sentence_stream_id],
            run_now,
        )
        program_language = program_cfg.get("language_code")
        if isinstance(program_language, str) and program_language:
            speech_language_by_stream[source_stream_id] = program_language
            speech_language_by_stream[sentence_stream_id] = program_language
        generated_card_overrides[sentence_stream_id] = sentence_cards(
            content,
            language_code=program_language,
        )
        example_sentences_by_stream[source_stream_id] = example_sentences_by_word_id(
            content,
            language_code=program_language,
        )
        sentence_content_updates[content_path] = content
        sentence_content_programs[content_path] = program_id
        sentence_program_contexts[sentence_stream_id] = (
            program_id,
            program_cfg,
            program_state,
            content,
        )
        if controls_source_new_cards(program_cfg):
            gated_new_cards[source_stream_id] = eligible_source_word_ids(
                program_state
            )
        cards_dir = Path("cards")
        cards_dir.mkdir(exist_ok=True)
        candidate_snapshot = build_candidate_snapshot(
            program_id,
            program_cfg.get("feed_title", program_id),
            program_state,
            run_now,
        )
        with (cards_dir / f"{program_id}_candidates.json").open(
            mode="w",
            encoding="utf-8",
        ) as file:
            json.dump(candidate_snapshot, file, ensure_ascii=False, indent=2)
            file.write("\n")
        print(f"[{program_id}] Processed sentence program: {result}.")

    for stream_key, stream_cfg in streams.items():
        # Autodetect stream type for backwards compatibility
        stream_type = stream_cfg.get("type")
        if not stream_type:
            if "csv_file" in stream_cfg:
                stream_type = "flashcard"
            elif "folder" in stream_cfg:
                stream_type = "pdf_folder"
            else:
                continue

        stream_history = stream_states[stream_key]
        xml_filename = Path(f"{stream_key}.xml")
        feed_url = f"{BASE_URL}/{xml_filename}"

        fg = FeedGenerator()
        fg.id(feed_url)
        fg.title(stream_cfg.get("feed_title", stream_key))
        fg.description(f"Daily feed for {stream_key}")
        fg.link(href=feed_url, rel="self")
        fg.language("en")

        if stream_type == "flashcard":
            process_flashcards(stream_key, stream_cfg, stream_history, fg, dispatch_payload)
        elif stream_type == "book_queue":
            process_book_queue(stream_key, stream_cfg, stream_history, fg, dispatch_payload)
        elif stream_type in {"pdf_folder", "current_book"}:
            process_pdf_folder(
                stream_key,
                stream_cfg,
                stream_history,
                fg,
                BASE_URL,
                dispatch_payload,
                run_now,
            )
        elif stream_type == "anki_deck":
            after_review_events = None
            if stream_key in sentence_program_contexts:
                (
                    program_id,
                    program_cfg,
                    program_state,
                    content,
                ) = sentence_program_contexts[stream_key]

                def reconcile_sentence_reviews(
                    program_id=program_id,
                    program_cfg=program_cfg,
                    program_state=program_state,
                    content=content,
                    stream_history=stream_history,
                ):
                    review_result = apply_sentence_review_results(
                        program_id,
                        program_cfg["sentence_stream"],
                        program_state,
                        stream_history,
                        content,
                        dispatch_payload,
                        int(
                            program_cfg.get(
                                "promotion_threshold_sentence_passes", 3
                            )
                        ),
                        run_now,
                    )
                    if any(review_result.values()):
                        print(
                            f"[{program_id}] Reconciled sentence reviews: "
                            f"{review_result}."
                        )
                    reconcile_sentence_audio(
                        program_id,
                        program_cfg,
                        content,
                    )
                    return sentence_cards(
                        content,
                        language_code=program_cfg.get("language_code"),
                    )

                after_review_events = reconcile_sentence_reviews
            snapshot = process_anki_deck(
                stream_key,
                stream_cfg,
                stream_history,
                fg,
                BASE_URL,
                dispatch_payload,
                run_now,
                all_cards_override=generated_card_overrides.get(stream_key),
                eligible_new_card_ids=gated_new_cards.get(stream_key),
                after_review_events=after_review_events,
                reviews_preprocessed=stream_key in preprocessed_anki_streams,
                example_sentences=example_sentences_by_stream.get(stream_key),
                speech_language_code=speech_language_by_stream.get(stream_key),
            )
            if snapshot is not None:
                anki_snapshots[stream_key] = snapshot

        fg.rss_file(str(xml_filename), pretty=True)
        print(f"Generated {xml_filename}")

    for (
        sentence_stream_id,
        (program_id, program_cfg, program_state, _content),
    ) in sentence_program_contexts.items():
        source_stream_id = program_cfg["source_stream"]
        missing_snapshots = [
            stream_id
            for stream_id in (source_stream_id, sentence_stream_id)
            if stream_id not in anki_snapshots
        ]
        if missing_snapshots:
            raise RuntimeError(
                f"[{program_id}] missing source snapshots: "
                f"{', '.join(missing_snapshots)}"
            )
        combined_snapshot = build_combined_snapshot(
            program_id,
            program_cfg.get("feed_title", program_id),
            program_state,
            [
                anki_snapshots[source_stream_id],
                anki_snapshots[sentence_stream_id],
            ],
            run_now,
        )
        cards_dir = Path("cards")
        cards_dir.mkdir(exist_ok=True)
        save_json(
            cards_dir / f"{program_id}_program.json",
            combined_snapshot,
        )
        feed_filename = program_cfg.get("feed_file", f"{program_id}.xml")
        if Path(feed_filename).name != feed_filename or not feed_filename.endswith(
            ".xml"
        ):
            raise ValueError(f"[{program_id}] feed_file must be a root XML filename")
        feed_url = f"{BASE_URL}/{feed_filename}"
        program_feed = FeedGenerator()
        program_feed.id(feed_url)
        program_feed.title(program_cfg.get("feed_title", program_id))
        program_feed.description(f"Combined learning feed for {program_id}")
        program_feed.link(href=feed_url, rel="self")
        program_feed.language("en")
        entry = program_feed.add_entry()
        entry.id(f"{program_id}-combined-batch-{combined_snapshot['batch_id']}")
        entry.title(
            f"[{program_cfg.get('feed_title', program_id)}] "
            f"{len(combined_snapshot['cards'])} Cards Due"
        )
        entry.link(
            href=f"{BASE_URL}/reviewer.html?program={program_id}"
        )
        entry.description(
            "A shuffled review session combining vocabulary and sentence cards."
        )
        entry.pubDate(
            datetime.fromisoformat(
                program_state["combined_batch"]["created_at"].replace(
                    "Z", "+00:00"
                )
            )
        )
        program_feed.rss_file(feed_filename, pretty=True)
        print(f"[{program_id}] Generated combined feed {feed_filename}.")

    for content_path, content in sentence_content_updates.items():
        save_sentence_content(content_path, content)
        prune_sentence_audio(
            sentence_content_programs[content_path],
            content,
        )
    state_store.save_all()

# --- DECK PARSERS ---

def parse_csv_deck(csv_path: Path, base_url: str) -> list[dict]:
    cards = []
    with open(csv_path, mode="r", encoding="utf-8-sig") as f:
        reader = csv.DictReader(f)
        for row in reader:
            card_id = row["id"].strip()
            audio_url = row.get("audio_url", "").strip()
            if audio_url and not audio_url.startswith("http"):
                audio_url = f"{base_url}/{audio_url}"

            cards.append({
                "id": card_id,
                "entry_type": row.get("entry_type", "").strip() or "term",
                "front": {
                    "text": row.get("front", "").strip(),
                    "audio": audio_url if audio_url else None,
                    "image": row.get("image_url", "").strip() or None
                },
                "back": {
                    "text": row.get("back", "").strip(),
                    "notes": row.get("notes", "").strip() or None
                }
            })
    return cards


def cantonese_recall_card(card: dict, language_code: str = "yue-HK") -> dict:
    characters = card["front"]["text"]
    yale, _, context = (card["back"].get("notes") or "").partition("\n\n")
    return {
        **card,
        "front": {"text": card["back"]["text"], "audio": None, "image": None},
        "back": {
            "text": yale or characters,
            "notes": "\n\n".join(filter(None, (characters if yale and yale != characters else "", context))) or None,
            **({"speak": {"text": characters, "lang": language_code}} if characters else {}),
        },
    }


def _is_han_character(character: str) -> bool:
    codepoint = ord(character)
    return any(start <= codepoint <= end for start, end in HAN_CODEPOINT_RANGES)


def add_character_lookup_links(
    stream_key: str,
    stream_cfg: dict,
    cards: list[dict],
) -> list[dict]:
    lookup_cfg = stream_cfg.get("character_lookup")
    if lookup_cfg is None:
        return cards
    if not isinstance(lookup_cfg, dict):
        raise ValueError(f"[{stream_key}] character_lookup must be an object")
    if lookup_cfg.get("provider") != "dong_chinese":
        raise ValueError(
            f"[{stream_key}] character_lookup.provider must be dong_chinese"
        )
    if lookup_cfg.get("placement", "back") != "back":
        raise ValueError(f"[{stream_key}] character_lookup.placement must be back")

    enriched_cards = []
    for card in cards:
        front_text = card.get("front", {}).get("text", "")
        characters = list(
            dict.fromkeys(
                character for character in front_text if _is_han_character(character)
            )
        )
        enriched_cards.append(
            {
                **card,
                "character_links": [
                    {
                        "character": character,
                        "url": (
                            "https://www.dong-chinese.com/wiki/"
                            f"{quote(character, safe='')}"
                        ),
                    }
                    for character in characters
                ],
            }
        )
    return enriched_cards


def write_practice_export(
    stream_key: str,
    stream_cfg: dict,
    all_cards: list[dict],
    stream_history: dict,
) -> int | None:
    export_cfg = stream_cfg.get("practice_export")
    if export_cfg is None:
        return None
    if not isinstance(export_cfg, dict):
        raise ValueError(f"[{stream_key}] practice_export must be an object")

    path_value = export_cfg.get("path")
    if not isinstance(path_value, str) or not path_value:
        raise ValueError(f"[{stream_key}] practice_export.path must be set")
    export_path = Path(path_value)
    if (
        export_path.is_absolute()
        or export_path.name != path_value
        or export_path.suffix.lower() != ".csv"
    ):
        raise ValueError(
            f"[{stream_key}] practice_export.path must be a root CSV filename"
        )

    minimum_interval_days = export_cfg.get("minimum_interval_days")
    if (
        isinstance(minimum_interval_days, bool)
        or not isinstance(minimum_interval_days, int)
        or minimum_interval_days < 0
    ):
        raise ValueError(
            f"[{stream_key}] practice_export.minimum_interval_days "
            "must be a non-negative integer"
        )

    card_states = stream_history.get("cards", {})
    exported_cards = [
        card
        for card in all_cards
        if int(card_states.get(card["id"], {}).get("interval_days", 0))
        > minimum_interval_days
    ]

    descriptor, temporary_name = tempfile.mkstemp(
        dir=export_path.parent,
        prefix=f".{export_path.name}.",
        suffix=".tmp",
        text=True,
    )
    temporary_path = Path(temporary_name)
    try:
        with os.fdopen(
            descriptor, mode="w", encoding="utf-8", newline=""
        ) as export_file:
            writer = csv.DictWriter(export_file, fieldnames=("id", "front", "back"))
            writer.writeheader()
            writer.writerows(
                {
                    "id": card["id"],
                    "front": card["front"]["text"],
                    "back": card["back"]["text"],
                }
                for card in exported_cards
            )
            export_file.flush()
            os.fsync(export_file.fileno())
        os.replace(temporary_path, export_path)
    finally:
        temporary_path.unlink(missing_ok=True)

    print(
        f"[{stream_key}] Exported {len(exported_cards)} practice cards "
        f"to {export_path}."
    )
    return len(exported_cards)


def parse_media_folder(folder_path: Path, base_url: str) -> list[dict]:
    cards = []
    audio_extensions = {".mp3", ".m4a", ".wav", ".ogg"}
    
    # Pair audio files with matching .txt description files
    for audio_file in sorted(folder_path.glob("*")):
        if audio_file.suffix.lower() in audio_extensions:
            card_id = audio_file.stem
            txt_file = folder_path / f"{card_id}.txt"
            
            back_text = ""
            if txt_file.exists():
                with open(txt_file, "r", encoding="utf-8") as f:
                    back_text = f.read().strip()

            cards.append({
                "id": card_id,
                "front": {
                    "text": f"🔊 Audio Prompt: {card_id}",
                    "audio": f"{base_url}/{folder_path.name}/{audio_file.name}",
                    "image": None
                },
                "back": {
                    "text": back_text if back_text else card_id,
                    "notes": None
                }
            })
    return cards


def load_anki_cards(stream_cfg: dict, base_url: str) -> list[dict]:
    source_type = stream_cfg.get("source_type", "csv")
    path = Path(stream_cfg["path"])
    if not path.exists():
        raise FileNotFoundError(f"deck path does not exist: {path}")
    if source_type == "csv":
        return parse_csv_deck(path, base_url)
    if source_type == "media_folder":
        return parse_media_folder(path, base_url)
    if source_type == "generated_sentences":
        program_id = stream_cfg.get("program_id")
        if not isinstance(program_id, str) or not program_id:
            raise ValueError("generated sentence deck requires program_id")
        return sentence_cards(load_sentence_content(path, program_id))
    raise ValueError(f"unsupported Anki source type: {source_type}")

# --- PROCESSOR FOR ANKI DECKS ---

def process_anki_deck(
    stream_key: str,
    stream_cfg: dict,
    stream_history: dict,
    fg,
    base_url: str,
    dispatch_payload: dict,
    now: datetime | None = None,
    all_cards_override: list[dict] | None = None,
    eligible_new_card_ids: set[str] | None = None,
    after_review_events=None,
    reviews_preprocessed: bool = False,
    example_sentences: dict[str, dict] | None = None,
    speech_language_code: str | None = None,
):
    now = now or datetime.now(timezone.utc)
    if all_cards_override is None:
        try:
            all_cards = load_anki_cards(stream_cfg, base_url)
        except FileNotFoundError as error:
            print(f"Warning: {error}.")
            return
    else:
        all_cards = all_cards_override

    batch_card_ids = [card["id"] for card in all_cards]
    if eligible_new_card_ids is not None:
        scheduled_ids = set(stream_history.get("cards", {}))
        batch_card_ids = [
            card_id
            for card_id in batch_card_ids
            if card_id in scheduled_ids or card_id in eligible_new_card_ids
        ]

    # The HKT rollover freezes membership before any reviews mutate the batch.
    batch = ensure_daily_batch(
        stream_history,
        batch_card_ids,
        stream_cfg.get("new_cards_per_day", 50),
        now,
    )

    if (
        not reviews_preprocessed
        and
        dispatch_payload.get("event_type") == "anki_review"
        and dispatch_payload.get("deck_id") == stream_key
    ):
        raw_events = dispatch_payload.get("events")
        if raw_events is None:
            raw_events = [dispatch_payload]
        if not isinstance(raw_events, list):
            print(f"[{stream_key}] Ignoring Anki dispatch: events must be a list.")
        else:
            result = apply_review_events(
                stream_key, stream_history, raw_events, now
            )
            print(f"[{stream_key}] Processed Anki reviews: {result}.")
    if after_review_events is not None:
        updated_cards = after_review_events()
        if updated_cards is not None:
            all_cards = updated_cards
    all_cards = add_character_lookup_links(
        stream_key,
        stream_cfg,
        all_cards,
    )
    write_practice_export(
        stream_key,
        stream_cfg,
        all_cards,
        stream_history,
    )

    scheduler = FSRSScheduler()
    front_text_scale = float(stream_cfg.get("front_text_scale", 1.0))
    if not 0.5 <= front_text_scale <= 4:
        raise ValueError(
            f"[{stream_key}] front_text_scale must be between 0.5 and 4."
        )
    compiled_payload = build_deck_snapshot(
        stream_key,
        stream_cfg.get("feed_title", stream_key.title()),
        all_cards,
        stream_history,
        now,
        scheduler,
        front_text_scale,
    )
    resolved_speech_lang = stream_cfg.get("language_code") or speech_language_code
    if stream_key == "cantonese_vocab":
        # Reverse only the review view: generation still targets the Cantonese form.
        compiled_payload["cards"] = [
            cantonese_recall_card(card, resolved_speech_lang or "yue-HK")
            for card in compiled_payload["cards"]
        ]
    elif resolved_speech_lang:
        for card in compiled_payload["cards"]:
            front = card["front"]
            if front.get("text") and not front.get("audio") and not front.get("speak"):
                card["front"] = {
                    **front,
                    "speak": {"text": front["text"], "lang": resolved_speech_lang},
                }
    if example_sentences:
        for card in compiled_payload["cards"]:
            example = example_sentences.get(card["id"])
            if example:
                card["back"] = {**card["back"], "example_sentence": example}
    if not compiled_payload["cards"]:
        print(f"[{stream_key}] No cards due today!")

    # Save the authoritative active batch snapshot for the reviewer.
    cards_dir = Path("cards")
    cards_dir.mkdir(exist_ok=True)
    deck_json_path = cards_dir / f"{stream_key}_deck.json"
    
    with open(deck_json_path, "w", encoding="utf-8") as f:
        json.dump(compiled_payload, f, indent=2)

    # Reuse one GUID for the HKT day so review updates do not create unread items.
    web_reviewer_url = f"{base_url}/reviewer.html?deck={stream_key}"
    card_count = len(compiled_payload["cards"])
    
    fe = fg.add_entry()
    fe.id(f"{stream_key}-anki-batch-{batch['date']}")
    fe.title(f"[{stream_cfg.get('feed_title', stream_key.title())}] {card_count} Cards Due")
    fe.link(href=web_reviewer_url)
    fe.description(f"Tap to start today's review session ({card_count} cards pending).")
    fe.pubDate(datetime.fromisoformat(batch["created_at"].replace("Z", "+00:00")))

    # 6. Export RSS file
    rss_filepath = Path(f"{stream_key}.xml")
    # fg.rss_file(rss_filepath, pretty=True)
    print(f"[{stream_key}] Saved feed to {rss_filepath}")
    return compiled_payload

if __name__ == "__main__":
    main()
