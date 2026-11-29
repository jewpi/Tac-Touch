#include <sensor_quality_state.h>

tactile::ChannelReadState channel;
tactile::QualityPolicy policy;
volatile tactile::QualityState observed;

void setup() {
  const tactile::RawValues raw = {0, 0, 0, 0, 255};
  channel.record(tactile::ReadResult::success(raw), 0);
  observed = tactile::evaluateQuality(channel, policy).state;
  channel.record(tactile::ReadResult::failure(), 1);
  observed = tactile::evaluateQuality(channel, policy).state;
}

void loop() {}
