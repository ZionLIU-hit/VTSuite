#pragma once

#include <QtGlobal>

namespace vtsuite {
// Count the contiguous runs in the same representatives sent to the renderer.
struct HistoryPlotRuns {
  qsizetype count = 0;
  qsizetype isolated = 0;
  qsizetype length = 0;

  void add(bool valid, bool breakBefore) {
    if (breakBefore || !valid) length = 0;
    if (!valid) return;
    if (++length == 1) {
      ++count;
      ++isolated;
    } else if (length == 2) {
      --isolated;
    }
  }
  qsizetype breaks() const { return count ? count - 1 : 0; }
};
}
