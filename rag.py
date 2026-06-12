import os
from dotenv import load_dotenv
from groq import Groq
from ingest import embedder

load_dotenv()
groq_client = Groq(api_key=os.environ["GROQ_API_KEY"])


def retrieve(collection, query, k=4):
    q_emb = embedder.encode([query]).tolist()
    results = collection.query(query_embeddings=q_emb, n_results=k)
    return list(zip(results["documents"][0], results["metadatas"][0]))


def answer_question(collection, question, k=4, model="llama-3.1-8b-instant", verbose=True):
    chunks = retrieve(collection, question, k=k)

    context = ""
    for text, meta in chunks:
        loc = meta.get("page") or meta.get("slide") or meta.get("section") or "?"
        context += f"[Source: {meta['source']}, page/slide {loc}]\n{text}\n\n"

    prompt = f"""You are a study assistant. Answer the question using ONLY the context below.
If the answer is not in the context, say you don't know — do not make things up.
Always cite the source file and page/slide number for any claim.

Context:
{context}

Question: {question}
"""

    response = groq_client.chat.completions.create(
        model=model,
        messages=[{"role": "user", "content": prompt}],
    )

    if verbose:
        usage = response.usage
        print(f"[tokens] prompt={usage.prompt_tokens}  completion={usage.completion_tokens}  total={usage.total_tokens}  model={model}")

    return response.choices[0].message.content