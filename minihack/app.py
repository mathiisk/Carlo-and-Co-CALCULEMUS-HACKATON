import os
import streamlit as st

from agent import (
    StudyAgent,
    index_uploads,
    build_collection_from_folder,
    get_collection,
    has_api_key,
    DEFAULT_COURSE,
)

# --- Page Configuration ---
st.set_page_config(page_title="Calculemus Study Agent", page_icon="🎓", layout="wide")

st.title("🎓 Calculemus: Personalized Study Agent")
st.markdown(
    "Upload your course PDFs in the sidebar and click **Process & Index**. "
    "Then ask questions — answers are grounded in your materials with citations."
)

# --- API key check (fail friendly, not with a traceback) ---
if not has_api_key():
    st.error(
        "**GROQ_API_KEY not found.** Create a file named `.env` in the project root "
        "containing:\n\n```\nGROQ_API_KEY=your_key_here\n```\n\nThen restart the app."
    )
    st.stop()

# Path to the bundled sample course (for instant demoing).
_SAMPLE_FOLDER = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
    "course_files", "course1",
)

# --- State Management ---
if "agent" not in st.session_state:
    st.session_state.agent = None
if "chat_history" not in st.session_state:
    st.session_state.chat_history = []
if "indexed_files" not in st.session_state:
    st.session_state.indexed_files = []


def _make_agent(collection):
    st.session_state.agent = StudyAgent(collection=collection)
    st.session_state.chat_history = []


# --- Sidebar UI: Knowledge Base ---
with st.sidebar:
    st.header("📂 Knowledge Base")

    uploaded_files = st.file_uploader(
        "Upload course PDFs (you can select many)",
        type=["pdf", "txt", "md", "docx", "pptx", "html"],
        accept_multiple_files=True,
    )

    if st.button("Process & Index", type="primary") and uploaded_files:
        with st.spinner(f"Indexing {len(uploaded_files)} file(s)..."):
            collection = index_uploads(uploaded_files, course_name=DEFAULT_COURSE)
            _make_agent(collection)
            st.session_state.indexed_files = [f.name for f in uploaded_files]
        st.success(f"Indexed {collection.count()} chunks from {len(uploaded_files)} file(s).")

    # One-click sample course (handy for a quick demo without finding files).
    if os.path.isdir(_SAMPLE_FOLDER):
        if st.button("📚 Load sample course"):
            with st.spinner("Indexing sample course..."):
                collection = build_collection_from_folder(_SAMPLE_FOLDER, DEFAULT_COURSE)
                _make_agent(collection)
                st.session_state.indexed_files = sorted(os.listdir(_SAMPLE_FOLDER))
            st.success(f"Indexed {collection.count()} chunks from the sample course.")

    # Fallback: reuse a previously indexed collection without re-uploading.
    existing = get_collection(DEFAULT_COURSE)
    if st.session_state.agent is None and existing is not None and existing.count() > 0:
        if st.button(f"Use existing index ({existing.count()} chunks)"):
            _make_agent(existing)
            st.success("Loaded existing index.")

    if st.session_state.indexed_files:
        st.caption("Indexed: " + ", ".join(st.session_state.indexed_files))

    if st.session_state.agent is not None:
        if st.button("🗑️ Clear chat"):
            st.session_state.agent.reset()
            st.session_state.chat_history = []

# --- Main UI: Chat Interface ---
for message in st.session_state.chat_history:
    with st.chat_message(message["role"]):
        st.markdown(message["content"])

if prompt := st.chat_input("Ask a question, request a summary, or look up a specific slide..."):
    if st.session_state.agent is None:
        st.warning("Upload and index course files first (sidebar → Process & Index).")
    else:
        with st.chat_message("user"):
            st.markdown(prompt)
        st.session_state.chat_history.append({"role": "user", "content": prompt})

        with st.chat_message("assistant"):
            with st.spinner("Searching course materials..."):
                response = st.session_state.agent.chat(prompt)
            st.markdown(response)
        st.session_state.chat_history.append({"role": "assistant", "content": response})
