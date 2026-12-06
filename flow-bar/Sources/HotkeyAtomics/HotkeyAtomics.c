#include "HotkeyAtomics.h"
#include <stdatomic.h>
#include <stdlib.h>

// The event tap must never wait for a main-thread lock, including under paging.
_Static_assert(ATOMIC_INT_LOCK_FREE == 2, "hotkey snapshots require lock-free integers");
struct VoiceBarHotkeyAtomic { _Atomic(unsigned int) value; };
VoiceBarHotkeyAtomic *VoiceBarHotkeyAtomicCreate(uint32_t value) {
    VoiceBarHotkeyAtomic *state = malloc(sizeof(*state));
    if (state) atomic_init(&state->value, value);
    return state;
}
void VoiceBarHotkeyAtomicDestroy(VoiceBarHotkeyAtomic *state) { free(state); }
uint32_t VoiceBarHotkeyAtomicLoad(const VoiceBarHotkeyAtomic *state) {
    return atomic_load_explicit(&state->value, memory_order_acquire);
}
void VoiceBarHotkeyAtomicStore(VoiceBarHotkeyAtomic *state, uint32_t value) {
    atomic_store_explicit(&state->value, value, memory_order_release);
}
void VoiceBarHotkeyAtomicSetBits(VoiceBarHotkeyAtomic *state, uint32_t mask) {
    atomic_fetch_or_explicit(&state->value, mask, memory_order_acq_rel);
}
uint32_t VoiceBarHotkeyAtomicClearBits(VoiceBarHotkeyAtomic *state, uint32_t mask) {
    return atomic_fetch_and_explicit(&state->value, ~mask, memory_order_acq_rel) & mask;
}
void VoiceBarHotkeyAtomicIncrement(VoiceBarHotkeyAtomic *state) {
    atomic_fetch_add_explicit(&state->value, 1, memory_order_acq_rel);
}
void VoiceBarHotkeyAtomicDecrement(VoiceBarHotkeyAtomic *state) {
    atomic_fetch_sub_explicit(&state->value, 1, memory_order_acq_rel);
}
