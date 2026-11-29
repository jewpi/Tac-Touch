#include <sensor_read_state.h>

tactile::ChannelReadState channel;
volatile bool observed;

void setup() {
  tactile::RawValues raw = {0, 0, 0, 0, 255};
  channel.record(tactile::ReadResult::success(raw), 0);
  channel.record(tactile::ReadResult::failure(), 1);
  observed = channel.currentRaw(raw);
}

void loop() {}
