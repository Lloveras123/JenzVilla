#include <Arduino.h>
#include "config.h"

#ifndef RELAY_ACTIVE_LOW
#define RELAY_ACTIVE_LOW true
#endif

constexpr uint8_t ROOM_COUNT = 3;
constexpr uint8_t ROOM_1 = 0;
constexpr uint8_t ROOM_5 = 1;
constexpr uint8_t KARAOKE_ROOM = 2;
constexpr size_t COMMAND_BUFFER_SIZE = 40;

struct RoomState
{
  uint8_t channel;
  uint8_t lockRelayPin;
  uint8_t lightRelayPin;
  bool isLocked;
  bool lightIsOn;
};

RoomState rooms[ROOM_COUNT] = {
    {1, 4, 5, true, false},
    {5, 8, 9, true, false},
    {3, 10, 11, true, false},
};

char commandBuffer[COMMAND_BUFFER_SIZE];
size_t commandLength = 0;

void setRelay(uint8_t pin, bool energized)
{
  const bool outputHigh = RELAY_ACTIVE_LOW ? !energized : energized;
  digitalWrite(pin, outputHigh ? HIGH : LOW);
}

void initializeRelay(uint8_t pin)
{
  digitalWrite(pin, RELAY_ACTIVE_LOW ? HIGH : LOW);
  pinMode(pin, OUTPUT);
}

void printStatus(uint8_t roomIndex)
{
  const RoomState &room = rooms[roomIndex];
  Serial.print(F("STATUS room="));
  Serial.print(room.channel);
  Serial.print(F(" lock="));
  Serial.print(room.isLocked ? F("locked") : F("unlocked"));
  Serial.print(F(" light="));
  Serial.print(room.lightIsOn ? F("on") : F("off"));
  Serial.println();
}

void printAllStatus()
{
  for (uint8_t roomIndex = 0; roomIndex < ROOM_COUNT; ++roomIndex)
  {
    printStatus(roomIndex);
  }
}

void setLock(uint8_t roomIndex, bool locked)
{
  RoomState &room = rooms[roomIndex];
  room.isLocked = locked;
  setRelay(room.lockRelayPin, !locked);
  printStatus(roomIndex);
}

void setLight(uint8_t roomIndex, bool on)
{
  RoomState &room = rooms[roomIndex];
  room.lightIsOn = on;
  setRelay(room.lightRelayPin, on);
  printStatus(roomIndex);
}

bool commandEquals(const char *command, const char *expected)
{
  while (*command != '\0' && *expected != '\0' && *command == *expected)
  {
    ++command;
    ++expected;
  }
  return *command == '\0' && *expected == '\0';
}

void handleRoomCommand(uint8_t roomIndex, const char *command)
{
  if (commandEquals(command, "LOCK"))
  {
    setLock(roomIndex, true);
  }
  else if (commandEquals(command, "UNLOCK"))
  {
    setLock(roomIndex, false);
  }
  else if (commandEquals(command, "LIGHT ON"))
  {
    setLight(roomIndex, true);
  }
  else if (commandEquals(command, "LIGHT OFF"))
  {
    setLight(roomIndex, false);
  }
  else
  {
    Serial.println(F("ERROR unknown room command."));
  }
}

void handleCommand(const char *command)
{
  if (commandEquals(command, "STATUS"))
  {
    printAllStatus();
  }
  else if (commandEquals(command, "LOCK"))
  {
    handleRoomCommand(ROOM_1, "LOCK");
  }
  else if (commandEquals(command, "UNLOCK"))
  {
    handleRoomCommand(ROOM_1, "UNLOCK");
  }
  else if (commandEquals(command, "LIGHT ON"))
  {
    handleRoomCommand(ROOM_1, "LIGHT ON");
  }
  else if (commandEquals(command, "LIGHT OFF"))
  {
    handleRoomCommand(ROOM_1, "LIGHT OFF");
  }
  else if (commandEquals(command, "ROOM 1 LOCK"))
  {
    handleRoomCommand(ROOM_1, "LOCK");
  }
  else if (commandEquals(command, "ROOM 1 UNLOCK"))
  {
    handleRoomCommand(ROOM_1, "UNLOCK");
  }
  else if (commandEquals(command, "ROOM 1 LIGHT ON"))
  {
    handleRoomCommand(ROOM_1, "LIGHT ON");
  }
  else if (commandEquals(command, "ROOM 1 LIGHT OFF"))
  {
    handleRoomCommand(ROOM_1, "LIGHT OFF");
  }
  else if (commandEquals(command, "ROOM 5 LOCK"))
  {
    handleRoomCommand(ROOM_5, "LOCK");
  }
  else if (commandEquals(command, "ROOM 5 UNLOCK"))
  {
    handleRoomCommand(ROOM_5, "UNLOCK");
  }
  else if (commandEquals(command, "ROOM 5 LIGHT ON"))
  {
    handleRoomCommand(ROOM_5, "LIGHT ON");
  }
  else if (commandEquals(command, "ROOM 5 LIGHT OFF"))
  {
    handleRoomCommand(ROOM_5, "LIGHT OFF");
  }
  else if (commandEquals(command, "ROOM 3 LOCK"))
  {
    handleRoomCommand(KARAOKE_ROOM, "LOCK");
  }
  else if (commandEquals(command, "ROOM 3 UNLOCK"))
  {
    handleRoomCommand(KARAOKE_ROOM, "UNLOCK");
  }
  else if (commandEquals(command, "ROOM 3 LIGHT ON"))
  {
    handleRoomCommand(KARAOKE_ROOM, "LIGHT ON");
  }
  else if (commandEquals(command, "ROOM 3 LIGHT OFF"))
  {
    handleRoomCommand(KARAOKE_ROOM, "LIGHT OFF");
  }
  else
  {
    Serial.println(F("ERROR unknown command. Use ROOM 1/3/5 LOCK, UNLOCK, LIGHT ON/OFF, or STATUS."));
  }
}

void readSerialCommands()
{
  while (Serial.available() > 0)
  {
    const char character = static_cast<char>(Serial.read());

    if (character == '\r')
    {
      continue;
    }

    if (character == '\n')
    {
      commandBuffer[commandLength] = '\0';
      if (commandLength > 0)
      {
        handleCommand(commandBuffer);
      }
      commandLength = 0;
      continue;
    }

    if (commandLength < sizeof(commandBuffer) - 1)
    {
      commandBuffer[commandLength++] = character;
    }
    else
    {
      commandLength = 0;
      Serial.println(F("ERROR command too long; input cleared."));
    }
  }
}

void setup()
{
  Serial.begin(115200);

  for (uint8_t roomIndex = 0; roomIndex < ROOM_COUNT; ++roomIndex)
  {
    RoomState &room = rooms[roomIndex];
    room.isLocked = true;
    room.lightIsOn = false;
    initializeRelay(room.lockRelayPin);
    initializeRelay(room.lightRelayPin);
  }

  Serial.println(F("SmartJenzSecurity Arduino UNO ready."));
  Serial.println(F("Commands: ROOM 1/3/5 LOCK, UNLOCK, LIGHT ON/OFF, STATUS"));
  Serial.println(F("All rooms have lock and light relays only."));
  Serial.println(F("Send commands in Serial Monitor at 115200 baud."));
  printAllStatus();
}

void loop()
{
  readSerialCommands();
}
