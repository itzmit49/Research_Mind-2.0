import asyncio
from datetime import datetime
import json
import os
import sys
import threading
from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

sys.path.append(os.path.dirname(os.path.abspath(__file__)))

from agents import research_graph, stream_research

app = FastAPI(
    title="ResearchMind API",
    description="FastAPI Backend powered by LangGraph",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

class ResearchRequest(BaseModel):
    topic: str


@app.get("/")
def root():
    return {
        "message": (
            "ResearchMind API is running. "
            "Use POST /api/research to run the LangGraph pipeline."
        )
    }


def _build_initial_state(topic_val: str) -> dict:
    return {
        "topic": topic_val,
        "search_results": [],
        "documents": [],
        "research": "",
        "report": "",
        "critic_feedback": "",
        "critic_score": 0.0,
        "retrieval_attempts": 0,
        "revision_count": 0,
    }


def _format_sse(event_type: str, data: dict) -> str:
    return f"event: {event_type}\ndata: {json.dumps(data)}\n\n"


@app.post("/api/research")
def run_research(req: ResearchRequest):
    topic_val = req.topic.strip()

    if not topic_val:
        raise HTTPException(
            status_code=400,
            detail="Research topic cannot be empty.",
        )

    initial_state = _build_initial_state(topic_val)

    try:
        result = research_graph.invoke(initial_state)

        return {
            "topic": topic_val,
            "generated_at": datetime.now().isoformat(),
            "search": "\n\n".join(result.get("search_results", [])),
            "reader": "\n\n".join(result.get("documents", [])),
            "writer": result.get("report", ""),
            "critic": result.get("critic_feedback", ""),
            "critic_score": result.get("critic_score", 0.0),
            "revision_count": result.get("revision_count", 0),
        }

    except Exception as e:
        print(f"Research pipeline failed: {e}")

        raise HTTPException(
            status_code=500,
            detail=f"Research pipeline execution failed: {str(e)}",
        )


@app.post("/api/research/stream")
async def stream_research_endpoint(req: ResearchRequest, request: Request):
    topic_val = req.topic.strip()

    if not topic_val:
        raise HTTPException(
            status_code=400,
            detail="Research topic cannot be empty.",
        )

    initial_state = _build_initial_state(topic_val)

    async def event_generator():
        loop = asyncio.get_running_loop()
        queue: asyncio.Queue = asyncio.Queue()
        cancel_event = threading.Event()

        def push(item):
            loop.call_soon_threadsafe(queue.put_nowait, item)

        def worker():
            try:
                for event in stream_research(initial_state, cancel_event=cancel_event):
                    if cancel_event.is_set():
                        break
                    push(("event", event))
            except Exception as exc:
                print(f"Streaming research pipeline failed: {exc}")
                if not cancel_event.is_set():
                    push(("error", str(exc)))
            finally:
                push(("done", None))

        threading.Thread(target=worker, daemon=True).start()

        idle_ticks = 0
        try:
            while True:
                if await request.is_disconnected():
                    cancel_event.set()
                    break

                try:
                    kind, payload = await asyncio.wait_for(queue.get(), timeout=0.5)
                except asyncio.TimeoutError:
                    idle_ticks += 1
                    if idle_ticks >= 30:
                        idle_ticks = 0
                        yield ": keepalive\n\n"
                    continue

                idle_ticks = 0

                if kind == "done":
                    break

                if kind == "error":
                    yield _format_sse(
                        "error",
                        {
                            "type": "error",
                            "agent": "pipeline",
                            "status": "Failed",
                            "message": f"Research pipeline execution failed: {payload}",
                        },
                    )
                    break

                event_type = payload.get("type", "message")
                yield _format_sse(event_type, payload)
        except asyncio.CancelledError:
            cancel_event.set()
            raise
        finally:
            cancel_event.set()

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache, no-transform",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(
        "main:app",
        host="127.0.0.1",
        port=8000,
        reload=True,
    )
