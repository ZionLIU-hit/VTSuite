#pragma once
namespace vtc {
// Optional caller-owned cancellation checkpoint; no Runtime, DSH or UI dependency.
using OperationCheckpoint = void (*)();
inline thread_local OperationCheckpoint operationCheckpoint = nullptr;
inline void checkOperation() { if (operationCheckpoint) operationCheckpoint(); }
}
