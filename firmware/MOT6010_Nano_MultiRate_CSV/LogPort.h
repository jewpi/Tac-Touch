#pragma once
#include "Config.h"
#if MOT_CSV_ENABLED
#include "CsvOutput.h"
#define MOT_LOG diag()
#else
#define MOT_LOG Serial
#endif
