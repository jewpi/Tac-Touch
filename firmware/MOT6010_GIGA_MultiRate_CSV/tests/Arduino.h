#pragma once
#include <cstdint>
#include <cstddef>
#include <sstream>
#include <string>
#include <vector>
#include <utility>
#include <type_traits>
constexpr int HIGH=1, LOW=0, INPUT=0, OUTPUT=1, SDA=20, SCL=21, HEX=16;
inline uint64_t fakeUs=0;
inline bool busLow=false;
inline uint32_t millis(){return static_cast<uint32_t>(fakeUs/1000);}
inline uint32_t micros(){return static_cast<uint32_t>(fakeUs);}
inline void delay(uint32_t ms){fakeUs+=uint64_t(ms)*1000;}
inline void delayMicroseconds(unsigned int us){fakeUs+=us;}
inline int (*digitalReadHook)(int) = nullptr;
inline int digitalRead(int pin){return digitalReadHook?digitalReadHook(pin):(busLow?LOW:HIGH);}
inline std::vector<std::pair<int,int>> pinModes;
inline void pinMode(int p,int m){pinModes.emplace_back(p,m);}
inline void digitalWrite(int,int){}
inline void (*serialTextHook)(const char*) = nullptr;
struct MockSerial {
 std::string output,lastFlushedLine;
 size_t flushSize=0;
 bool connected=true;
 void begin(uint32_t){}
 explicit operator bool()const{return connected;}
 void print(char v){output+=v;}
 void print(const char* v){if(serialTextHook)serialTextHook(v);output+=v?v:"<null>";}
 template<class T> void print(T v){std::ostringstream s;if constexpr(std::is_integral_v<T>)s<<+v;else s<<v;output+=s.str();}
 template<class T> void print(T v,int base){std::ostringstream s;if(base==HEX)s<<std::uppercase<<std::hex<<+v;else s<<+v;output+=s.str();}
 void println(){output+='\n';}
 template<class T>void println(T v){print(v);println();}
 void flush(){flushSize=output.size();size_t end=output.size();if(end&&output[end-1]=='\n')--end;auto pos=end?output.rfind('\n',end-1):std::string::npos;lastFlushedLine=output.substr(pos==std::string::npos?0:pos+1,end-(pos==std::string::npos?0:pos+1));}
};
inline MockSerial Serial;
