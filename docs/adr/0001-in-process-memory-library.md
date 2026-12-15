# Keep Recall Engine as an in-process library

The first consumer API will be a TypeScript library imported by a host application, not a standalone HTTP service. Recall Engine owns memory storage and memory-specific orchestration, while the host application owns the conversational model call; this keeps the initial integration simple and matches the code already built. A single connection factory will create and manage the Redis, PostgreSQL, and Qdrant clients, and expose grouped conversation, working-memory, semantic-memory, and episodic-memory operations.
