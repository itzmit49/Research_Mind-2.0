from datetime import datetime
import os
import re
from typing import TypedDict

from dotenv import load_dotenv
from langchain.agents import create_agent
from langchain_core.output_parsers import StrOutputParser
from langchain_core.prompts import ChatPromptTemplate
from langchain_openai import ChatOpenAI
from langgraph.config import get_stream_writer
from langgraph.graph import END, START, StateGraph

from tools import scrape_url, web_search

load_dotenv()




llm = ChatOpenAI(
    model="openrouter/free",
    api_key=os.getenv("OPENROUTER_API_KEY"),
    base_url="https://openrouter.ai/api/v1",
    temperature=0,
    
)


#1st agent 
search_agent = create_agent(
    model=llm,
    tools=[web_search]
)
#2nd agent 

reader_agent = create_agent(
    model=llm,
    tools=[scrape_url]
)



#writer chain 

writer_prompt = ChatPromptTemplate.from_messages([
    ("system", "You are an expert research writer. Write clear, structured, well-cited GitHub-Flavored Markdown reports."),
    ("human", """Write a detailed research report on the topic below.

Topic: {topic}
Report Date: {current_date}

Research Gathered:
{research}

Structure the report with these exact Markdown headings:
## Executive Summary
## Methodology
## Key Findings
(Include at least 3 well-explained, evidence-backed points.)
## Detailed Analysis
## Limitations
## Conclusion
## Sources
(List all retrieved URLs as clickable Markdown links, e.g. - [Source Name](https://example.com).)

Be detailed, factual, and professional. Use clean GitHub-Flavored Markdown (headings, lists, tables, links) and avoid raw HTML tags.
Use the provided Report Date ({current_date}) if referencing the report date; never invent or guess publication or report dates.

SOURCE AND CITATION RULES:

1. Use only sources provided in the research data.
2. Never invent report titles, authors, organizations, URLs,
   statistics, or publication dates.
3. Every source must include its original URL as a valid http/https link.
4. Attach inline citations to relevant claims in the report.
5. If a claim cannot be verified from the retrieved sources,
   explicitly identify it as unverified.
6. Do not include sources that were not actually retrieved.



REVISION MODE:

You are revising an existing research report.

Previous Report:
{previous_report}

Critic Feedback:
{feedback}

Research Evidence:
{research}

Your task:

1. Identify every weakness mentioned by the Critic.
2. Create a concrete improvement for each weakness.
3. Replace weak or outdated statistics with better-supported
   evidence from the retrieved research.
4. Prioritize official reports, regulatory publications,
   exchange data, and peer-reviewed research.
5. Remove unsupported statistics rather than guessing.
6. Ensure Methodology and Limitations sections are thorough.
7. Add critical analysis, not just descriptive summaries.
8. Preserve accurate information from the previous report.
9. Keep the exact required section structure and clean Markdown formatting.

IMPORTANT:
Do not simply rewrite the previous report with different words.
Every revision must address the Critic's specific feedback.
Never invent sources, statistics, dates, or URLs.



"""),
])

writer_chain = writer_prompt | llm | StrOutputParser()

#critic_chain 


critic_prompt = ChatPromptTemplate.from_messages([
    (
        "system",
        """You are a strict research-report evaluator.
Evaluate factual accuracy, source quality, depth,
critical analysis, organization, and citation quality.

Always return a genuine report evaluation.
Never return a safety classification, moderation
label, or unrelated metadata.

Your first line MUST be exactly:
Score: X/10

Then include:
Strengths:
- At least two specific points

Areas to Improve:
- At least two specific points

One line verdict:
A concise evaluation of the report.

Use a score from 0 to 10. Be consistent and honest."""
    ),
    (
        "human",
        """Research topic: {topic}

Evaluate this report:
{report}"""
    ),
])


critic_chain = critic_prompt | llm | StrOutputParser()


#state
class ResearchState(TypedDict):
    topic: str
    search_results: list
    documents: list
    research: str
    report: str
    critic_feedback: str
    critic_score: float
    retrieval_attempts: int
    revision_count: int

MAX_RETRIEVAL_ATTEMPTS= 2
MAX_REVISIONS = 2
PASS_SCORE = 7.0

#nodes

def _emit_stream_event(payload: dict) -> None:
    """Safely emit a custom LangGraph stream event when running inside a stream."""
    try:
        writer = get_stream_writer()
        if writer:
            writer(payload)
    except RuntimeError:
        # Outside a runnable context (e.g., direct node unit call).
        pass


def search_node(state: ResearchState):
    """Search the web for relevant sources."""
    print("🔎 SEARCH NODE")
    attempt = state.get("retrieval_attempts", 0) + 1
    print("Attempt:", attempt)

    _emit_stream_event({
        "type": "agent_start",
        "agent": "search",
        "status": "Processing",
        "revision_count": state.get("revision_count", 0),
        "critic_score": None,
        "retrieval_attempts": attempt,
        "message": (
            f"Retrying web search (attempt {attempt})..."
            if attempt > 1
            else "Searching web sources..."
        ),
    })

    try:
        response = search_agent.invoke({
            "messages": [
                {
                    "role": "user",
                    "content": (
                        f"Research this topic: {state['topic']}. "
                        "Find relevant, credible sources. "
                        "Return the source URLs and key findings."
                    ),
                }
            ]
        })

        answer = response["messages"][-1].content

        return {
            "search_results": state.get("search_results", []) + [answer],
            "retrieval_attempts": attempt,
        }
    except Exception as exc:
        _emit_stream_event({
            "type": "agent_failed",
            "agent": "search",
            "status": "Failed",
            "revision_count": state.get("revision_count", 0),
            "critic_score": None,
            "retrieval_attempts": attempt,
            "message": str(exc),
        })
        raise


def read_node(state: ResearchState):

    print("📖 READ NODE")

    _emit_stream_event({
        "type": "agent_start",
        "agent": "read",
        "status": "Processing",
        "revision_count": state.get("revision_count", 0),
        "critic_score": None,
        "retrieval_attempts": state.get("retrieval_attempts", 0),
        "message": "Scraping and extracting content from sources...",
    })

    try:
        search_text = state["search_results"][-1]

        response = reader_agent.invoke({
            "messages": [
                {
                    "role": "user",
                    "content": (
                        f"Topic: {state['topic']}\n\n"
                        f"Search results:\n{search_text}\n\n"
                        "Use scrape_url to read the relevant URLs.\n\n"
                        "Instructions:\n"
                        "1. Extract useful information relevant to the topic.\n"
                        "2. Preserve the exact original source URLs.\n"
                        "3. Include important facts, statistics, and evidence.\n"
                        "4. Associate every finding with its source URL.\n"
                        "5. Never invent facts or citations.\n"
                        "6. Clearly mention when information cannot be verified.\n"
                    ),
                }
            ]
        })

        answer = response["messages"][-1].content

        # Extract original URLs directly from search results.
        urls = list(dict.fromkeys(
            re.findall(r"https?://[^\s<>\"']+", search_text)
        ))

        # Preserve URLs independently of the Reader's response.
        source_list = "\n".join(
            f"- {url}" for url in urls
        )

        document = (
            f"TOPIC: {state['topic']}\n\n"
            f"READER FINDINGS:\n{answer}\n\n"
            f"ORIGINAL SOURCE URLS:\n{source_list}"
        )

        previous = state.get("documents", [])

        updated_documents = previous + [document]

        return {
            "documents": updated_documents,
            "research": "\n\n".join(updated_documents),
        }
    except Exception as exc:
        _emit_stream_event({
            "type": "agent_failed",
            "agent": "read",
            "status": "Failed",
            "revision_count": state.get("revision_count", 0),
            "critic_score": None,
            "retrieval_attempts": state.get("retrieval_attempts", 0),
            "message": str(exc),
        })
        raise

def evaluate_retrieval(state: ResearchState):
    """Check whether useful research was gathered."""

    research = state.get("research", "").strip()

    insufficient = (
        len(research) < 300
        or "no relevant sources found" in research.lower()
    )

    if insufficient:
        return {
            "critic_feedback": (
                "Retrieved information appears insufficient. "
                "Try a more specific search query and find "
                "additional relevant sources."
            )
        }

    return {"critic_feedback": ""}

def route_retrieval(
    state: ResearchState,
) -> str:
    research = state.get("research", "").strip()
    feedback = state.get("critic_feedback", "")

    insufficient = (
        len(research) < 300
        or bool(feedback.strip())
    )

    if (
        insufficient
        and state["retrieval_attempts"] < MAX_RETRIEVAL_ATTEMPTS
    ):
        return "search"

    return "writer"

def writer_node(state: ResearchState):
    """Generate or revise the research report."""
    print("✍️ WRITER NODE")
    current_revisions = state.get("revision_count", 0)
    print("Draft/revision:", current_revisions + 1)

    is_revising = current_revisions > 0
    prior_score = state.get("critic_score") if is_revising else None

    _emit_stream_event({
        "type": "agent_start",
        "agent": "writer",
        "status": "Revising" if is_revising else "Processing",
        "revision_count": current_revisions,
        "critic_score": prior_score,
        "message": (
            f"Revising research report (revision {current_revisions})..."
            if is_revising
            else "Drafting research report..."
        ),
    })

    try:
        report = writer_chain.invoke({
            "topic": state["topic"],
            "current_date": datetime.now().strftime("%B %d, %Y"),
            "research": state.get("research", ""),
            "feedback": state.get("critic_feedback", ""),
            "previous_report": state.get("report", ""),
        })

        return {
            "report": report,
            "revision_count": current_revisions + 1,
        }
    except Exception as exc:
        _emit_stream_event({
            "type": "agent_failed",
            "agent": "writer",
            "status": "Failed",
            "revision_count": current_revisions,
            "critic_score": prior_score,
            "message": str(exc),
        })
        raise


def critic_node(state: ResearchState):
    """Evaluate the report and validate the critic's response."""

    print("\n🧐 CRITIC NODE")
    current_revisions = state.get("revision_count", 0)
    prior_score = state.get("critic_score") if current_revisions > 1 else None

    _emit_stream_event({
        "type": "agent_start",
        "agent": "critic",
        "status": "Processing",
        "revision_count": current_revisions,
        "critic_score": prior_score,
        "message": "Evaluating research report quality...",
    })

    try:
        feedback = critic_chain.invoke({
            "topic": state["topic"],
            "report": state["report"],
        })

        print("\n--- RAW CRITIC RESPONSE ---")
        print(repr(feedback))
        print("---------------------------")

        match = re.search(
            r"Score:\s*(\d+(?:\.\d+)?)\s*/\s*10",
            feedback,
            re.IGNORECASE,
        )

        if not match:
            raise ValueError(
                "Critic returned an invalid evaluation. "
                f"Expected 'Score: X/10', received: {feedback!r}"
            )

        score = float(match.group(1))

        if not 0 <= score <= 10:
            raise ValueError(f"Critic score out of range: {score}")

        print(f"📊 Critic score: {score}/10")

        return {
            "critic_feedback": feedback,
            "critic_score": score,
        }
    except Exception as exc:
        _emit_stream_event({
            "type": "agent_failed",
            "agent": "critic",
            "status": "Failed",
            "revision_count": current_revisions,
            "critic_score": prior_score,
            "message": str(exc),
        })
        raise



def route_critic(state: ResearchState) -> str:
    score = state["critic_score"]
    revisions = state["revision_count"]

    if score < PASS_SCORE and revisions < MAX_REVISIONS + 1:
        print(f"↩️ Revising report: score={score}/10")
        return "writer"

    print(f"✅ Ending graph: score={score}/10")
    return "end"


#graph

Graph = StateGraph(ResearchState)

Graph.add_node("search", search_node)
Graph.add_node("read", read_node)
Graph.add_node("evaluate_retrieval", evaluate_retrieval)
Graph.add_node("writer", writer_node)
Graph.add_node("critic", critic_node)

Graph.add_edge(START, "search")
Graph.add_edge("search", "read")
Graph.add_edge("read", "evaluate_retrieval")

Graph.add_conditional_edges(
    "evaluate_retrieval",
    route_retrieval,
    {
        "search": "search",
        "writer": "writer",
    },
)

Graph.add_edge("writer", "critic")

Graph.add_conditional_edges(
    "critic",
    route_critic,
    {
        "writer": "writer",
        "end": END,
    },
)

research_graph = Graph.compile()


def stream_research(initial_state: ResearchState, cancel_event=None):
    """Stream real-time agent lifecycle, revision, and final result events."""
    accumulated = dict(initial_state)
    critic_has_scored = False

    for mode, chunk in research_graph.stream(
        initial_state,
        stream_mode=["updates", "custom"],
    ):
        if cancel_event is not None and cancel_event.is_set():
            return

        if mode == "custom":
            yield chunk
            continue

        if mode == "updates":
            for node_name, node_update in chunk.items():
                if isinstance(node_update, dict):
                    accumulated.update(node_update)

                score_value = (
                    accumulated.get("critic_score")
                    if critic_has_scored
                    else None
                )
                rev_count = accumulated.get("revision_count", 0)

                if node_name == "search":
                    results_list = accumulated.get("search_results", [])
                    yield {
                        "type": "agent_completed",
                        "agent": "search",
                        "status": "Completed",
                        "revision_count": rev_count,
                        "critic_score": score_value,
                        "retrieval_attempts": accumulated.get("retrieval_attempts", 0),
                        "output": results_list[-1] if results_list else "",
                        "message": "Web search completed.",
                    }
                elif node_name == "read":
                    docs_list = accumulated.get("documents", [])
                    yield {
                        "type": "agent_completed",
                        "agent": "read",
                        "status": "Completed",
                        "revision_count": rev_count,
                        "critic_score": score_value,
                        "retrieval_attempts": accumulated.get("retrieval_attempts", 0),
                        "output": docs_list[-1] if docs_list else "",
                        "message": "Source extraction completed.",
                    }
                elif node_name == "evaluate_retrieval":
                    if route_retrieval(accumulated) == "search":
                        yield {
                            "type": "retrieval_retry",
                            "agent": "search",
                            "status": "Processing",
                            "revision_count": rev_count,
                            "critic_score": score_value,
                            "retrieval_attempts": accumulated.get("retrieval_attempts", 0),
                            "message": (
                                "Retrieved sources insufficient. "
                                "Retrying search..."
                            ),
                        }
                elif node_name == "writer":
                    yield {
                        "type": "agent_completed",
                        "agent": "writer",
                        "status": "Completed",
                        "revision_count": rev_count,
                        "critic_score": score_value,
                        "output": accumulated.get("report", ""),
                        "message": (
                            f"Revision {rev_count - 1} completed."
                            if rev_count > 1
                            else "Initial draft completed."
                        ),
                    }
                elif node_name == "critic":
                    critic_has_scored = True
                    new_score = accumulated.get("critic_score", 0.0)
                    feedback = accumulated.get("critic_feedback", "")
                    yield {
                        "type": "agent_completed",
                        "agent": "critic",
                        "status": "Completed",
                        "revision_count": rev_count,
                        "critic_score": new_score,
                        "output": feedback,
                        "message": f"Critic evaluation completed ({new_score}/10).",
                    }

                    if route_critic(accumulated) == "writer":
                        yield {
                            "type": "revision",
                            "agent": "writer",
                            "status": "Revising",
                            "revision_count": rev_count,
                            "critic_score": new_score,
                            "output": feedback,
                            "message": (
                                f"Score {new_score}/10 below {PASS_SCORE}/10. "
                                f"Routing back to Writer for revision {rev_count}..."
                            ),
                        }

    if cancel_event is not None and cancel_event.is_set():
        return

    yield {
        "type": "final",
        "agent": "pipeline",
        "status": "Completed",
        "revision_count": accumulated.get("revision_count", 0),
        "critic_score": accumulated.get("critic_score", 0.0),
        "message": "Research workflow completed.",
        "result": {
            "topic": accumulated.get("topic", ""),
            "generated_at": datetime.now().isoformat(),
            "search": "\n\n".join(accumulated.get("search_results", [])),
            "reader": "\n\n".join(accumulated.get("documents", [])),
            "writer": accumulated.get("report", ""),
            "critic": accumulated.get("critic_feedback", ""),
            "critic_score": accumulated.get("critic_score", 0.0),
            "revision_count": accumulated.get("revision_count", 0),
        },
    }


if __name__ == "__main__":
    print("\n🔬 ResearchMind — LangGraph Runner\n")

    topic = input("Enter research topic: ").strip()

    if not topic:
        print("❌ Research topic cannot be empty.")
    else:
        initial_state = {
            "topic": topic,
            "search_results": [],
            "documents": [],
            "research": "",
            "report": "",
            "critic_feedback": "",
            "critic_score": 0.0,
            "retrieval_attempts": 0,
            "revision_count": 0,
        }

        print("\n🚀 Starting research workflow...\n")

        try:
            result = research_graph.invoke(initial_state)

            print("\n" + "=" * 60)
            print("📄 FINAL RESEARCH REPORT")
            print("=" * 60)
            print(result.get("report", ""))

            print("\n" + "=" * 60)
            print("🧐 CRITIC FEEDBACK")
            print("=" * 60)
            print(result.get("critic_feedback", ""))
            print(f"\nFinal score: {result.get('critic_score', 0)}/10")

            print("\n✅ Research workflow completed!")

        except Exception as e:
            print(f"\n❌ Research workflow failed: {e}")
