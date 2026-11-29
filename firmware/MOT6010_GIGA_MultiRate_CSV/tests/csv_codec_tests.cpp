#include "Arduino.h"
#include "../CsvProtocol.h"
#include <algorithm>
#include <array>
#include <functional>
#include <iostream>
#include <sstream>
#include <stdexcept>
#include <string>
#include <vector>

static unsigned cases = 0;
static void check(bool yes, const char* reason) { if (!yes) throw std::runtime_error(reason); }
static void test(const char* name, const std::function<void()>& body) {
  body(); ++cases; std::cout << "PASS " << name << '\n';
}
static std::vector<std::string> split(std::string line) {
  if (!line.empty() && line.back() == '\n') line.pop_back();
  std::vector<std::string> fields;
  std::istringstream in(line);
  for (std::string field; std::getline(in,field,',');) fields.push_back(field);
  return fields;
}
static std::vector<long long> encoded(const CsvFrame& frame,
                                     const uint32_t* generations,
                                     const bool* seen) {
  char buffer[384];
  const auto size = CsvProtocol::format(frame,generations,seen,buffer,sizeof(buffer));
  check(size > 0 && size == std::string(buffer).size(),"format did not return complete length");
  check(buffer[size-1]=='\n',"data row has no LF");
  const auto text = split(buffer);
  check(text.size()==49,"numeric row does not contain exactly 49 fields");
  std::vector<long long> values;
  for (const auto& field:text) {
    size_t used=0; const auto number=std::stoll(field,&used);
    check(used==field.size(),"noninteger or extra text entered numeric row");
    values.push_back(number);
  }
  return values;
}
static ChannelRecord live(uint8_t ch) {
  ChannelRecord c;
  c.qualification=Q_PASS;c.state=RS_READY;
  c.sample.valid=true;c.sample.motion=true;c.sample.dx=ch+1;c.sample.dy=-static_cast<int>(ch)-1;
  c.quality.valid=true;c.quality.frameAvg=40+ch;c.quality.shutter=17+ch;c.quality.iqa=90+ch;
  c.quality.atMs=1005;c.qualityGeneration=7+ch;
  return c;
}

int main(){try{
  test("header preserves all original field names with fixed physical channel slots",[]{
    const auto h=split(CsvProtocol::header());
    check(h.size()==49 && h[0]=="time_ms","header count/time field changed");
    const char* suffixes[]={"dx","dy","frame_avg","shutter","iqa","status"};
    for(unsigned ch=0;ch<8;++ch)
      for(unsigned field=0;field<6;++field)
        check(h[1+6*ch+field]=="ch"+std::to_string(ch)+"_"+suffixes[field],
              "header reorders channels or original five values");
  });
  test("capture freezes new motion and independent cached quality by physical channel",[]{
    ChannelRecord channels[8];for(uint8_t ch=0;ch<8;++ch)channels[ch]=live(ch);
    CsvFrame frame;CsvProtocol::capture(frame,1000,1010,channels,true);
    channels[3].sample.dx=1234;channels[3].quality.iqa=255;
    uint32_t generations[8]={};bool seen[8]={};const auto values=encoded(frame,generations,seen);
    check(values[0]==1000,"timestamp is not the frozen scan start");
    for(unsigned ch=0;ch<8;++ch){const unsigned at=1+ch*6;
      check(values[at]==ch+1 && values[at+1]==-static_cast<int>(ch)-1 &&
                values[at+2]==40+ch && values[at+3]==17+ch && values[at+4]==90+ch,
            "motion/quality channel mapping was lost or remained mutable");
      check(values[at+5]==1031,"fresh moving sample status is not 1+2+4+1024");
    }
  });
  test("raw signed12 endpoints and legacy-looking quality tuple remain valid",[]{
    ChannelRecord channels[8];for(uint8_t ch=0;ch<8;++ch)channels[ch]=live(ch);
    const int16_t edges[]={-2048,-2047,2047};
    for(uint8_t ch=0;ch<8;++ch){
      channels[ch].sample.dx=edges[ch%3];channels[ch].sample.dy=edges[(ch+1)%3];
      channels[ch].quality.frameAvg=0;channels[ch].quality.shutter=0;channels[ch].quality.iqa=255;
    }
    CsvFrame frame;CsvProtocol::capture(frame,1000,1010,channels,true);
    uint32_t generations[8]={};bool seen[8]={};auto values=encoded(frame,generations,seen);
    for(uint8_t ch=0;ch<8;++ch){const unsigned at=1+ch*6;
      check(values[at]==edges[ch%3] && values[at+1]==edges[(ch+1)%3] &&
                values[at+2]==0 && values[at+3]==0 && values[at+4]==255 &&
                (values[at+5]&CsvStatus::MOTION_VALID) && (values[at+5]&CsvStatus::QUALITY_VALID) &&
                !(values[at+5]&CsvStatus::RESERVED_LEGACY_SATURATED),
            "encoder inferred failure from a raw endpoint or quality tuple");
    }
    frame.channel[0].status|=CsvStatus::RESERVED_LEGACY_SATURATED;
    values=encoded(frame,generations,seen);
    check(!(values[6]&CsvStatus::RESERVED_LEGACY_SATURATED),"reserved legacy bit emitted by formatter");
  });
  test("freshness uses completion timestamp rather than underflowing scan start",[]{
    ChannelRecord channels[8];channels[0]=live(0);
    CsvFrame frame;CsvProtocol::capture(frame,1000,1010,channels,true);
    check(!(frame.channel[0].status&CsvStatus::QUALITY_STALE),
          "quality completed after scan start was marked stale by unsigned underflow");
    CsvProtocol::capture(frame,1000,1005+MOT_QUALITY_INTERVAL_US*MOT_QUALITY_STALE_PERIODS/1000+1,
                         channels,true);
    check(frame.channel[0].status&CsvStatus::QUALITY_STALE,"old quality was not marked stale");
  });
  test("motion and quality validity independently select zero padding",[]{
    ChannelRecord channels[8];channels[0]=live(0);channels[1]=live(1);
    channels[0].sample.valid=false;channels[1].quality.valid=false;
    CsvFrame frame;CsvProtocol::capture(frame,1000,1010,channels,true);
    uint32_t generations[8]={};bool seen[8]={};const auto values=encoded(frame,generations,seen);
    check(values[1]==0 && values[2]==0 && values[3]==40 &&
              !(values[6]&CsvStatus::MOTION_VALID) && (values[6]&CsvStatus::QUALITY_VALID),
          "invalid motion erased valid cached quality or retained its validity flag");
    check(values[7]==2 && values[8]==-2 && values[9]==0 && values[10]==0 && values[11]==0 &&
              (values[12]&CsvStatus::MOTION_VALID) && !(values[12]&CsvStatus::QUALITY_VALID),
          "quality-only failure erased motion or left valid quality flag");
  });
  test("wire padding depends only on each validity bit and does not mutate frozen values",[]{
    CsvFrame frame;
    frame.channel[0].dx=123;frame.channel[0].dy=-456;
    frame.channel[0].frameAvg=77;frame.channel[0].shutter=88;frame.channel[0].iqa=99;
    frame.channel[0].status=CsvStatus::EXCLUDED|CsvStatus::BUS_BLOCKED;
    frame.channel[1].dx=0;frame.channel[1].dy=0;
    frame.channel[1].frameAvg=0;frame.channel[1].shutter=0;frame.channel[1].iqa=0;
    frame.channel[1].status=CsvStatus::MOTION_VALID|CsvStatus::QUALITY_VALID|CsvStatus::RECOVERING;
    uint32_t generations[8]={};bool seen[8]={};const auto values=encoded(frame,generations,seen);
    for(unsigned field=1;field<=5;++field)check(values[field]==0,"stale invalid field leaked onto wire");
    check(values[6]==768,"combined exclusion/bus status changed");
    check(frame.channel[0].dx==123 && frame.channel[0].iqa==99,"format changed frozen source values");
    check((values[12]&3)==3 && (values[12]&CsvStatus::RECOVERING),
          "valid stationary/quality zeros were discarded because of recovery state");
    check(CsvProtocol::VERSION==3,"producer protocol version is not v3");
  });
  test("all runtime states remain representable including valid motion during recovery",[]{
    ChannelRecord channels[8];for(uint8_t ch=0;ch<8;++ch)channels[ch]=live(ch);
    channels[0].state=RS_RECOVERING;channels[1].state=RS_SETTLING;channels[2].state=RS_OFFLINE;
    channels[3].sample.valid=false;
    channels[4].qualification=Q_READ_FAIL; // Deliberately leave stale live values set.
    CsvFrame frame;CsvProtocol::capture(frame,1000,1010,channels,false);
    check((frame.channel[0].status&(CsvStatus::MOTION_VALID|CsvStatus::RECOVERING))==17,
          "valid motion and recovering state cannot coexist");
    check(frame.channel[1].status&CsvStatus::SETTLING,"settling bit missing");
    check(frame.channel[2].status&CsvStatus::OFFLINE,"offline bit missing");
    check(!(frame.channel[3].status&CsvStatus::MOTION_VALID),"invalid motion became valid");
    check(frame.channel[4].status==(CsvStatus::EXCLUDED|CsvStatus::BUS_BLOCKED) &&
              frame.channel[4].dx==-32768 && frame.channel[4].iqa==-1,
          "excluded channel transmitted stale live data or changed field layout");
    for(const auto& ch:frame.channel)check(ch.status&CsvStatus::BUS_BLOCKED,"global bus flag missing");
  });
  test("quality new follows generation even when values are unchanged and format is pure",[]{
    ChannelRecord channels[8];channels[0]=live(0);
    CsvFrame frame;CsvProtocol::capture(frame,1000,1010,channels,true);
    uint32_t generations[8]={};bool seen[8]={};
    auto values=encoded(frame,generations,seen);
    check(values[6]&CsvStatus::QUALITY_NEW,"first valid quality was not new");
    check(generations[0]==0 && !seen[0],"formatter prematurely mutated last-sent state");
    generations[0]=channels[0].qualityGeneration;seen[0]=true;
    values=encoded(frame,generations,seen);
    check(!(values[6]&CsvStatus::QUALITY_NEW),"cache repeat counted as a fresh quality read");
    check(values[3]==40 && values[4]==17 && values[5]==90 && (values[6]&CsvStatus::QUALITY_VALID),
          "valid repeated quality cache was replaced by zero padding");
    ++frame.channel[0].qualityGeneration;values=encoded(frame,generations,seen);
    check(values[6]&CsvStatus::QUALITY_NEW,"equal-valued new quality sample was hidden");
    frame.channel[0].qualityGeneration=0;generations[0]=UINT32_MAX;values=encoded(frame,generations,seen);
    check(values[6]&CsvStatus::QUALITY_NEW,"quality generation rollover lost new flag");
  });
  test("short buffers fail atomically and null arguments do not expose partial CSV",[]{
    CsvFrame frame;uint32_t generations[8]={};bool seen[8]={};
    char buffer[32];std::fill(std::begin(buffer),std::end(buffer),'X');
    check(CsvProtocol::format(frame,generations,seen,buffer,sizeof(buffer))==0 && buffer[0]=='\0',
          "truncated row escaped as successful or visible data");
    buffer[0]='X';check(!CsvProtocol::format(frame,nullptr,seen,buffer,sizeof(buffer)) && !buffer[0],
                         "null generation argument left visible output");
    check(!CsvProtocol::format(frame,generations,seen,nullptr,384),"null buffer accepted");
  });
  test("maximum numeric widths still fit row buffer and keep 49 integer fields",[]{
    CsvFrame frame;frame.timeMs=UINT32_MAX;
    for(auto& ch:frame.channel){ch.dx=-2048;ch.dy=-2048;ch.frameAvg=255;ch.shutter=255;
      ch.iqa=255;ch.status=CsvStatus::KNOWN_MASK;ch.qualityGeneration=UINT32_MAX;}
    uint32_t generations[8]={};bool seen[8]={};const auto values=encoded(frame,generations,seen);
    check(values[0]==UINT32_MAX,"timestamp overflowed signed integer encoding");
    check(values[48]==CsvStatus::KNOWN_MASK,"status integer width was truncated");
  });
  test("cache age works across uint32 millis rollover",[]{
    ChannelRecord channels[8];channels[0]=live(0);channels[0].quality.atMs=UINT32_MAX-50;
    CsvFrame frame;CsvProtocol::capture(frame,UINT32_MAX-60,30,channels,true);
    check(!(frame.channel[0].status&CsvStatus::QUALITY_STALE),"fresh rollover cache appeared stale");
  });
  std::cout<<cases<<" CSV codec scenarios passed\n";return 0;
}catch(const std::exception& e){std::cerr<<"FAIL: "<<e.what()<<'\n';return 1;}}
