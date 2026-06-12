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


def retrieve_with_context(collection, query, k=4, context_radius=1):
    """
    Retrieve top k chunks and also include adjacent slides/pages/sections from the same source.
    context_radius: how many adjacent pages/slides/sections to include on each side (default 1).
    """
    q_emb = embedder.encode([query]).tolist()
    results = collection.query(query_embeddings=q_emb, n_results=k)
    
    retrieved_chunks = list(zip(results["documents"][0], results["metadatas"][0]))
    
    already_included = set()
    expanded_chunks = []
    
    # First add the originally retrieved chunks
    for text, meta in retrieved_chunks:
        key = (meta["source"], meta.get("page"), meta.get("slide"), meta.get("section"))
        already_included.add(key)
        expanded_chunks.append((text, meta))
    
    # Then find and add adjacent chunks from the same source
    for text, meta in retrieved_chunks:
        source = meta["source"]
        page = meta.get("page")
        slide = meta.get("slide")
        section = meta.get("section")
        
        # Get all chunks from this source
        try:
            source_results = collection.get(where={"source": source})
        except Exception:
            # If where filtering fails, skip context retrieval for this chunk
            continue
        
        if not source_results["documents"]:
            continue
        
        source_chunks = list(zip(source_results["documents"], source_results["metadatas"]))
        
        # Sort by location (page, slide, or section)
        source_chunks.sort(
            key=lambda x: x[1].get("page") or x[1].get("slide") or x[1].get("section") or 0
        )
        
        # Find current chunk and add neighbors
        for i, (chunk_text, chunk_meta) in enumerate(source_chunks):
            current_loc = (chunk_meta.get("page"), chunk_meta.get("slide"), chunk_meta.get("section"))
            query_loc = (page, slide, section)
            
            if current_loc == query_loc:
                # Add neighbors within context_radius
                for offset in range(-context_radius, context_radius + 1):
                    if offset == 0:
                        continue
                    neighbor_idx = i + offset
                    if 0 <= neighbor_idx < len(source_chunks):
                        neighbor_text, neighbor_meta = source_chunks[neighbor_idx]
                        key = (neighbor_meta["source"], neighbor_meta.get("page"), 
                               neighbor_meta.get("slide"), neighbor_meta.get("section"))
                        if key not in already_included:
                            expanded_chunks.append((neighbor_text, neighbor_meta))
                            already_included.add(key)
                break
    
    return expanded_chunks


def answer_question(collection, question, k=4, model="llama-3.3-70b-versatile", verbose=True, use_context=False):
    if use_context:
        chunks = retrieve_with_context(collection, question, k=k, context_radius=1)
    else:
        chunks = retrieve(collection, question, k=k)

    context = ""
    for text, meta in chunks:
        loc = meta.get("page") or meta.get("slide") or meta.get("section") or "?"
        context += f"[Source: {meta['source']}, page/slide/section {loc}]\n{text}\n\n"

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