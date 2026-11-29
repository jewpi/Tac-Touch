#include "Arduino.h"
#include "../GigaUsbTx.h"
#include <iostream>
#include <stdexcept>
#include <string>

static void require(bool ok) { if (!ok) throw std::runtime_error("USB adapter invariant"); }
int main() {
  try {
    GigaUsbTx tx; tx.begin(921600); require(_SerialUSB.baud == 921600);
    std::string text(100, 'x');
    require(tx.writeSome(reinterpret_cast<const uint8_t*>(text.data()), text.size()) == 63);
    require(_SerialUSB.calls == 1 && _SerialUSB.lastRequest == 63);
    std::cout << "PASS adapter uses one bounded-size nonblocking core call\n";
    _SerialUSB.capacity = 7;
    require(tx.writeSome(reinterpret_cast<const uint8_t*>(text.data()), 20) == 7);
    require(_SerialUSB.calls == 2 && _SerialUSB.accepted.size() == 70);
    std::cout << "PASS partial core acceptance is returned without retry or duplication\n";
    _SerialUSB.capacity = 0;
    require(tx.writeSome(reinterpret_cast<const uint8_t*>(text.data()), 20) == 0);
    require(_SerialUSB.calls == 3);
    std::cout << "PASS full core TX buffer returns zero after one call\n";
    _SerialUSB.dtrValue = false;
    require(!tx.connected() && tx.writeSome(reinterpret_cast<const uint8_t*>(text.data()), 20) == 0);
    _SerialUSB.dtrValue = true; _SerialUSB.attached = false;
    require(!tx.connected() && tx.writeSome(reinterpret_cast<const uint8_t*>(text.data()), 20) == 0);
    require(tx.writeSome(nullptr, 1) == 0 && tx.writeSome(reinterpret_cast<const uint8_t*>(text.data()), 0) == 0);
    require(_SerialUSB.calls == 3);
    std::cout << "PASS disconnected/DTR-off/empty inputs do not enter the send API\n";
    _SerialUSB.attached = true; _SerialUSB.input = std::string("Q")+static_cast<char>(255);
    require(tx.readByte()=='Q' && tx.readByte()==255 && tx.readByte()==-1);
    require(_SerialUSB.availableCalls==3 && _SerialUSB.readCalls==2 && _SerialUSB.calls==3);
    std::cout << "PASS receive consumes one available unsigned byte and returns immediately when empty\n";
    _SerialUSB.input = "R"; _SerialUSB.inputOffset = 0; _SerialUSB.dtrValue = false;
    require(tx.readByte()==-1 && _SerialUSB.availableCalls==3 && _SerialUSB.inputOffset==0);
    _SerialUSB.dtrValue = true; _SerialUSB.attached = false;
    require(tx.readByte()==-1 && _SerialUSB.availableCalls==3 && _SerialUSB.inputOffset==0);
    _SerialUSB.attached = true;
    require(tx.readByte()=='R' && _SerialUSB.readCalls==3);
    std::cout << "PASS receive does not touch the core RX API while detached or DTR-off\n";
    std::cout << "6 GIGA USB adapter scenarios passed\n";
  } catch (const std::exception& error) { std::cerr << "FAIL " << error.what() << '\n'; return 1; }
}
